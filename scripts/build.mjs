#!/usr/bin/env node
// IB Games – builds games.json and images/ from GitHub.
//
// The game list comes from three sources:
//   1. games.config.json – the "seed" list + "overrides" (name, desc, category, status, links…)
//   2. every public repo of the owner that has an ibgames.json file in its root (wins over 1)
//   3. repos with the topic in games.config.json ("ibgames")
// A game is kept only if its link really works (HTTP 200 play page, download page, or an existing
// release) – except status "soon" (בקרוב), which is listed even without a link.
//
// Images: browser games get a 1280x720 Playwright screenshot, download-only games get their best
// art on a blurred 16:9 background, and anything else gets a generated cover.
// An image is regenerated only when the repo was pushed since the last build (or with --force).
//
// Needs: gh (GH_TOKEN in CI), playwright (chromium), sharp. Run: node scripts/build.mjs [--force] [--only repo]

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { chromium } from 'playwright';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMG_DIR = path.join(ROOT, 'images');
const CONFIG = JSON.parse(await fs.readFile(path.join(ROOT, 'games.config.json'), 'utf8'));
const OWNER = CONFIG.owner;
const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const ONLY = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
const W = 1280, H = 720;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 ibgames-build';

const log = (...a) => console.log(...a);

// ---------- GitHub (through gh, so the same code works locally and in Actions) ----------
async function gh(endpoint, params = {}) {
  const argv = ['api', '-X', 'GET', endpoint, '-H', 'Accept: application/vnd.github+json'];
  for (const [k, v] of Object.entries(params)) argv.push('-f', `${k}=${v}`);
  try {
    const { stdout } = await run('gh', argv, { maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (e) {
    const msg = String(e.stdout || e.stderr || e.message);
    if (/Not Found|404|empty/i.test(msg)) return null;
    throw new Error(`gh api ${endpoint}: ${msg.slice(0, 300)}`);
  }
}

// all public repos of the owner (users/:owner/repos; falls back to search where that path is not served)
async function publicRepos() {
  const out = [];
  try {
    for (let page = 1; page <= 10; page++) {
      const res = await gh(`users/${OWNER}/repos`, { per_page: 100, page, type: 'owner' });
      if (!Array.isArray(res) || !res.length) break;
      out.push(...res);
      if (res.length < 100) break;
    }
  } catch {
    for (let page = 1; page <= 10; page++) {
      const res = await gh('search/repositories', { q: `user:${OWNER} fork:true`, per_page: 100, page });
      const items = res?.items || [];
      out.push(...items);
      if (items.length < 100) break;
    }
  }
  return out.filter((r) => !r.private && !r.fork && !r.archived && r.size > 0);
}

const STATUSES = ['ready', 'wip', 'soon'];

// ibgames.json in a repo's root → override fields (null when the file is missing or invalid)
async function readManifest(repo, branch = 'HEAD') {
  const url = `${process.env.IBGAMES_RAW_BASE || "https://raw.githubusercontent.com"}/${OWNER}/${repo}/${branch}/ibgames.json`; // env: tests only
  const r = await httpGet(url, { text: true, timeout: 15000 });
  if (r.status !== 200 || !r.body) return null;
  let m;
  try { m = JSON.parse(r.body.replace(/^\uFEFF/, '')); } catch { log(`   ${repo}/ibgames.json is not valid JSON – ignored`); return null; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const o = {};
  if (typeof m.name === 'string' && m.name.trim()) o.name = m.name.trim();
  const desc = m.description ?? m.desc;
  if (typeof desc === 'string' && desc.trim()) o.desc = desc.trim();
  if (CONFIG.categories.includes(m.category)) o.category = m.category;
  if (STATUSES.includes(m.status)) o.status = m.status;
  for (const k of ['play', 'download', 'art']) if (typeof m[k] === 'string' && /^https?:\/\//.test(m[k])) o[k] = m[k];
  return o;
}

async function topicRepos() {
  const res = await gh('search/repositories', { q: `user:${OWNER} topic:${CONFIG.topic} fork:true`, per_page: 100 });
  return (res?.items || []).map((r) => r.name);
}

// ---------- HTTP ----------
async function httpGet(url, { text = false, timeout = 20000 } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeout) });
      const modified = res.headers.get('last-modified');
      if (!text) { res.body?.cancel?.(); return { status: res.status, url: res.url, modified }; }
      return { status: res.status, url: res.url, modified, body: res.ok ? await res.text() : '' };
    } catch (e) {
      if (attempt === 2) return { status: 0, error: e.message };
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
}
async function httpBuffer(url) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------- text helpers ----------
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
const meta = (html, re) => { const m = html.match(re); return m ? decode(m[1]) : ''; };
const pageTitle = (html) => meta(html, /<title[^>]*>([^<]*)<\/title>/i);
const pageDesc = (html) => meta(html, /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i)
  || meta(html, /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)/i);
const ogImage = (html) => meta(html, /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']*)/i);
const hasHebrew = (s) => /[֐-׿]/.test(s || '');

function oneLine(s, max = 90) {
  s = (s || '').replace(/\s+/g, ' ').replace(/[*_`#>]/g, '').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const at = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(', '), cut.lastIndexOf(' '));
  return cut.slice(0, at > 40 ? at : max).replace(/[,.\s:–-]+$/, '') + '…';
}

function readmeSummary(md) {
  if (!md) return '';
  const lines = md.replace(/<[^>]+>/g, '').split('\n').map((l) => l.trim());
  for (const l of lines) {
    if (!l || l.startsWith('#') || l.startsWith('|') || l.startsWith('!') || l.startsWith('```') || l.startsWith('-') || l.startsWith('**[')) continue;
    if (/https?:\/\//.test(l) && l.length < 80) continue;
    if (hasHebrew(l) && l.length > 25) return l;
  }
  return '';
}

function readmeName(md) {
  const m = (md || '').match(/^#\s+(.+)$/m);
  return m ? m[1].replace(/\(.*?\)/g, '').replace(/[^\p{L}\p{N}\s'’־–-]/gu, '').trim() : '';
}

const CATEGORY_RULES = [
  ['קלפים ולוח', /קלפ|לוח|שחמט|דמקה|card|board|chess/i],
  ['משחקי ילדים', /ילדים|לימוד|גן |kids|children|educational/i],
  ['חשיבה ומילים', /מיל|חיד|טריוויה|ויקי|word|puzzle|quiz|trivia/i],
  ['משחקים עם חברים', /חברים|שיתופי|משפחה|שחקנים|co-?op|multiplayer|party/i],
  ['סימולציה', /סימול|חווה|ניהול|simulat|farm|tycoon/i],
];
const guessCategory = (text) => (CATEGORY_RULES.find(([, re]) => re.test(text)) || ['פלטפורמה ופעולה'])[0];

function platformsFrom(assets, hasPlay) {
  const p = new Set();
  if (hasPlay) p.add('browser');
  for (const a of assets) {
    const n = a.toLowerCase();
    if (n.endsWith('.apk') || n.endsWith('.aab')) p.add('android');
    if (n.endsWith('.exe') || n.endsWith('.msi') || /win(dows)?[^/]*\.zip$/.test(n)) p.add('windows');
    if (n.endsWith('.appimage') || n.endsWith('.deb') || n.endsWith('.rpm') || /linux[^/]*\.(tar\.gz|zip)$/.test(n)) p.add('linux');
  }
  return ['browser', 'android', 'windows', 'linux'].filter((x) => p.has(x));
}

// a Pages site that is a download landing page rather than the game itself
function looksLikeDownloadPage(html) {
  const title = pageTitle(html);
  const dl = (html.match(/releases\/(latest\/)?download\//g) || []).length;
  const canvas = /<canvas/i.test(html);
  const app = /id=["'](app|root|game)["']|type=["']module["']/i.test(html);
  return /הורדה|download/i.test(title) || (dl >= 2 && !canvas && !app);
}

// ---------- discovery ----------
function soonOnly(repo, o, info) {
  if (!o.name) return { skip: 'בקרוב, אבל בלי שם' };
  return {
    game: {
      repo, name: o.name, desc: oneLine(o.desc || ''), category: CONFIG.categories.includes(o.category) ? o.category : guessCategory(`${o.name} ${o.desc || ''}`),
      status: 'soon', platforms: [], type: 'soon', url: null, repoUrl: info?.private === false ? info.html_url : null, releaseUrl: null,
      image: `images/${repo}.webp`, updated: (info?.pushed_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10), pushedAt: info?.pushed_at || 'soon',
    },
    pagesHtml: '', pagesUrl: '', info, override: o,
  };
}

const tryGh = (endpoint, params) => gh(endpoint, params).catch(() => null);

// a game hosted outside GitHub (e.g. Firebase Hosting): "standalone": true in its override.
// No repo is read – name, desc, links and category come from games.config.json; links must answer 200.
async function describeStandalone(id, o, status) {
  if (!o.name) return { skip: 'משחק בלי מאגר, אבל בלי שם' };
  let play = null, download = null, pageHtml = '', modified = null;
  if (o.play) {
    const r = await httpGet(o.play, { text: true });
    if (r.status === 200) { play = o.play; pageHtml = r.body; modified = r.modified; }
  }
  if (o.download) {
    const r = await httpGet(o.download);
    if (r.status === 200) { download = o.download; modified ||= r.modified; }
  }
  if (!play && !download) return status === 'soon' ? soonOnly(id, o, null) : { skip: o.play || o.download ? 'הקישור לא עובד' : 'אין קישור למשחק' };
  const desc = o.desc || [pageDesc(pageHtml)].find(hasHebrew) || '';
  const updated = o.updated || (modified ? new Date(modified).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));
  return {
    game: {
      repo: id,
      name: o.name,
      desc: oneLine(desc),
      category: CONFIG.categories.includes(o.category) ? o.category : guessCategory(`${o.name} ${desc}`),
      status,
      platforms: platformsFrom(download ? [download] : [], !!play),
      type: play ? 'play' : 'download',
      url: play || download,
      repoUrl: null,
      releaseUrl: download,
      image: `images/${id}.webp`,
      updated,
      // the image is redone when the hosted site is redeployed (Last-Modified) or the entry changes
      pushedAt: `site:${createHash('sha1').update(`${modified || ''}|${JSON.stringify(o)}`).digest('hex').slice(0, 12)}`,
    },
    pagesHtml: pageHtml, pagesUrl: play || '', info: null, override: o,
  };
}

async function describe(repo, manifest, scannedInfo) {
  // ibgames.json wins over games.config.json, field by field
  const o = { ...(CONFIG.overrides[repo] || {}), ...(manifest || {}) };
  const status = STATUSES.includes(o.status) ? o.status : 'ready';
  if (o.standalone) return describeStandalone(repo, o, status);
  const info = (await tryGh(`repos/${OWNER}/${repo}`)) || scannedInfo || null;
  const unusable = !info ? 'מאגר פרטי או לא קיים – אין קישור ציבורי' : info.private ? 'מאגר פרטי או לא קיים – אין קישור ציבורי'
    : info.archived && !o.play ? 'מאגר בארכיון' : info.size === 0 && !o.play && !o.download ? 'מאגר ריק' : null;
  if (unusable) return status === 'soon' ? soonOnly(repo, o, info) : { skip: unusable };

  const readmeRes = await tryGh(`repos/${OWNER}/${repo}/readme`);
  const readme = readmeRes?.content ? Buffer.from(readmeRes.content, 'base64').toString('utf8') : '';
  const release = await tryGh(`repos/${OWNER}/${repo}/releases/latest`);
  const assets = release?.assets?.map((a) => a.name) || [];

  const pagesUrl = info.has_pages ? `https://${OWNER.toLowerCase()}.github.io/${repo}/` : (info.homepage || '');
  let pagesHtml = '';
  if (pagesUrl) {
    const r = await httpGet(pagesUrl, { text: true });
    if (r.status === 200) pagesHtml = r.body;
  }

  // primary link: play in browser > download page > latest release page
  let play = null, download = null;
  if (o.play) {
    const r = await httpGet(o.play);
    if (r.status === 200) play = o.play;
  } else if (pagesHtml && !o.download && !looksLikeDownloadPage(pagesHtml)) {
    play = pagesUrl;
  }
  if (!play) {
    const candidates = [o.download, pagesHtml ? pagesUrl : null].filter(Boolean);
    for (const c of candidates) { if ((await httpGet(c)).status === 200) { download = c; break; } }
    if (!download && release?.html_url && assets.length) {
      if ((await httpGet(release.html_url)).status === 200) download = release.html_url;
    }
  }
  if (!play && !download) {
    if (status === 'soon') return soonOnly(repo, { ...o, name: o.name || readmeName(readme) || repo, desc: o.desc || info.description || readmeSummary(readme) }, info);
    return { skip: pagesUrl || release ? 'הקישור לא עובד' : 'אין אתר משחק ואין גרסה להורדה' };
  }

  const pageHtml = play ? (play === pagesUrl ? pagesHtml : (await httpGet(play, { text: true })).body || pagesHtml) : pagesHtml;
  const titleName = pageTitle(pageHtml).split(/\s[|–—-]\s/)[0].trim();
  const name = o.name || (hasHebrew(titleName) ? titleName : '') || readmeName(readme) || (info.description || '').split(/[:–—]/)[0].trim() || repo;
  const descSrc = o.desc || [pageDesc(pagesHtml), info.description, readmeSummary(readme)].find(hasHebrew) || info.description || '';
  let desc = descSrc;
  // drop a leading "<name> –" from auto descriptions
  if (!o.desc) desc = desc.replace(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:–—-]\\s*`), '');
  const category = o.category && CONFIG.categories.includes(o.category) ? o.category : guessCategory(`${name} ${desc} ${info.description || ''} ${readme.slice(0, 2000)}`);

  return {
    game: {
      repo,
      name,
      desc: oneLine(desc),
      category,
      status,
      platforms: platformsFrom(assets, !!play),
      type: play ? 'play' : 'download',
      url: play || download,
      repoUrl: info.html_url,
      releaseUrl: release?.html_url || null,
      image: `images/${repo}.webp`,
      updated: (info.pushed_at || info.updated_at || '').slice(0, 10),
      pushedAt: info.pushed_at,
    },
    pagesHtml,
    pagesUrl,
    info,
    override: o,
  };
}

// ---------- images ----------
async function isBlank(buf) {
  const { channels } = await sharp(buf).stats();
  return channels.slice(0, 3).every((c) => c.stdev < 7);
}

let browser;
async function getBrowser() {
  if (!browser) browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
  return browser;
}

async function screenshot(url, o = {}) {
  const b = await getBrowser();
  const ctx = await b.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, locale: 'he-IL', userAgent: UA });
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 45000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForSelector('canvas, #app *, #root *, main, button', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(o.wait ?? 3500);
    for (const step of o.clicks || []) {
      // {"taps":[x,y],"every":ms,"for":ms}: keep tapping (flappy-style games), no pause afterwards
      if (step && typeof step === 'object' && !Array.isArray(step) && step.taps) {
        const end = Date.now() + (step.for || 3000);
        while (Date.now() < end) { await page.mouse.click(step.taps[0], step.taps[1]); await page.waitForTimeout(step.every || 350); }
        continue;
      }
      if (typeof step === 'string' && step.startsWith('key:')) await page.keyboard.press(step.slice(4));
      else if (typeof step === 'string') await page.click(step, { timeout: 4000 }).catch(() => {});
      else await page.mouse.click(step[0], step[1]);
      await page.waitForTimeout(1500);
    }
    if (o.clicks?.length) await page.waitForTimeout(o.afterWait ?? 2000);
    // finishAnimations: end CSS transitions first (menus that fade out over the game)
    return await page.screenshot({ type: 'png', animations: o.finishAnimations ? 'disabled' : 'allow' });
  } finally {
    await ctx.close();
  }
}

async function artOnBlur(buf) {
  const img = sharp(buf).rotate();
  const { width, height } = await img.metadata();
  const ratio = width / height;
  if (ratio > 1.6 && ratio < 1.95) return sharp(buf).resize(W, H, { fit: 'cover' }).png().toBuffer();
  const bg = await sharp(buf).resize(W, H, { fit: 'cover' }).blur(38).modulate({ brightness: 0.55, saturation: 1.2 }).png().toBuffer();
  const maxW = Math.round(W * 0.92), maxH = Math.round(H * 0.86);
  const isIcon = Math.abs(ratio - 1) < 0.15 && width < 1100;
  const fg = await sharp(buf).resize(isIcon ? 360 : maxW, isIcon ? 360 : maxH, { fit: 'inside' }).png().toBuffer();
  const meta = await sharp(fg).metadata();
  const radius = isIcon ? 72 : 22;
  const mask = Buffer.from(`<svg width="${meta.width}" height="${meta.height}"><rect width="100%" height="100%" rx="${radius}" ry="${radius}"/></svg>`);
  const rounded = await sharp(fg).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  return sharp(bg)
    .composite([{ input: rounded, left: Math.round((W - meta.width) / 2), top: Math.round((H - meta.height) / 2) }])
    .png().toBuffer();
}

const CATEGORY_ICON = {
  'פלטפורמה ופעולה': '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
  'משחקי ילדים': '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01"/>',
  'חשיבה ומילים': '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>',
  'משחקים עם חברים': '<circle cx="9" cy="8" r="3.5"/><circle cx="17" cy="9" r="2.5"/><path d="M3 20a6 6 0 0 1 12 0M15 20a4.5 4.5 0 0 1 6-4.2"/>',
  'סימולציה': '<path d="M12 3 3 8l9 5 9-5zM3 13l9 5 9-5M3 18l9 5 9-5"/>',
  'קלפים ולוח': '<rect x="3" y="5" width="11" height="15" rx="2"/><path d="M14 7.5 19.5 9a1.5 1.5 0 0 1 1 1.8L17.6 20"/>',
};
const PALETTES = [['#ff5f6d', '#ffc371'], ['#7f5cff', '#28c8ff'], ['#00c48c', '#007cf0'], ['#ff4fd8', '#6a5cff'], ['#ff8a00', '#e52e71'], ['#13c2c2', '#5b8def']];

async function generatedCover(game) {
  const [a, c] = PALETTES[[...game.repo].reduce((s, ch) => s + ch.charCodeAt(0), 0) % PALETTES.length];
  const icon = CATEGORY_ICON[game.category] || CATEGORY_ICON['פלטפורמה ופעולה'];
  const html = `<!doctype html><html dir="rtl"><head><meta charset="utf-8">
  <link href="https://fonts.googleapis.com/css2?family=Heebo:wght@800;900&display=block" rel="stylesheet">
  <style>html,body{margin:0;width:${W}px;height:${H}px;overflow:hidden}
  body{background:radial-gradient(120% 90% at 85% 10%, ${c} 0%, transparent 60%), linear-gradient(135deg, ${a}, #14112b 85%);
  font-family:Heebo,sans-serif;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:28px}
  svg{width:150px;height:150px;stroke:#fff;fill:none;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;filter:drop-shadow(0 10px 30px rgba(0,0,0,.35))}
  h1{margin:0;font-size:${game.name.length > 14 ? 92 : 128}px;font-weight:900;letter-spacing:-1px;text-shadow:0 10px 40px rgba(0,0,0,.35);text-align:center;padding:0 60px;line-height:1}
  p{margin:0;font-size:34px;font-weight:800;opacity:.85}</style></head>
  <body><svg viewBox="0 0 24 24">${icon}</svg><h1>${game.name}</h1><p>${game.category}</p></body></html>`;
  const b = await getBrowser();
  const page = await b.newPage({ viewport: { width: W, height: H } });
  await page.setContent(html, { waitUntil: 'networkidle' }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  const buf = await page.screenshot({ type: 'png' });
  await page.close();
  return buf;
}

async function findRepoArt(d) {
  const o = d.override;
  const list = [];
  if (o.art) list.push(o.art);
  const og = ogImage(d.pagesHtml);
  if (og) list.push(new URL(og, d.pagesUrl).href);
  // images on the landing page (skip tiny icons/logos first, use them as last resort)
  for (const m of d.pagesHtml.matchAll(/<img[^>]+src=["']([^"']+\.(?:png|jpe?g|webp))["']/gi)) list.push(new URL(m[1], d.pagesUrl).href);
  // art files committed in the repo
  const tree = d.info && !d.info.private ? await tryGh(`repos/${OWNER}/${d.game.repo}/git/trees/${d.info.default_branch}`, { recursive: '1' }) : null;
  const files = (tree?.tree || []).filter((t) => t.type === 'blob' && /\.(png|jpe?g|webp)$/i.test(t.path) && !/node_modules|addons\/|third.?party|polyhaven|textures?\/|fonts?\//i.test(t.path));
  const score = (p) => (/title|cover|hero|banner|screenshot|shot|design|mockup|og\./i.test(p) ? 3 : 0) + (/icon|logo|ic_launcher|playstore/i.test(p) ? 1 : 0);
  files.filter((f) => score(f.path) > 0 && f.size > 8000).sort((x, y) => score(y.path) - score(x.path) || y.size - x.size).slice(0, 4)
    .forEach((f) => list.push(`https://raw.githubusercontent.com/${OWNER}/${d.game.repo}/${d.info.default_branch}/${f.path.split('/').map(encodeURIComponent).join('/')}`));
  // svg app icon as the very last art option
  const svgIcon = (tree?.tree || []).find((t) => /(app_?icon|icon|logo)\.svg$/i.test(t.path) && !/addons|node_modules/.test(t.path));
  if (svgIcon) list.push(`https://raw.githubusercontent.com/${OWNER}/${d.game.repo}/${d.info.default_branch}/${svgIcon.path}`);
  return [...new Set(list)];
}

async function makeImage(d) {
  const g = d.game;
  const out = path.join(ROOT, g.image);
  let buf = null, how = '';
  // preferArt: the game publishes its own gameplay capture (e.g. a WebGL build that needs a real GPU)
  if (g.type === 'play' && !d.override.preferArt) {
    try {
      const shot = await screenshot(g.url, d.override.shot || {});
      if (!(await isBlank(shot))) { buf = await sharp(shot).resize(W, H, { fit: 'cover' }).png().toBuffer(); how = 'screenshot'; }
    } catch (e) { log(`   screenshot failed: ${e.message}`); }
  }
  if (!buf) {
    for (const url of await findRepoArt(d)) {
      try {
        let src = await httpBuffer(url);
        if (url.endsWith('.svg')) src = await sharp(src, { density: 600 }).resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
        const m = await sharp(src).metadata();
        if (!url.endsWith('.svg') && (m.width < 256 || m.height < 200)) continue;
        if (url.endsWith('.svg')) { buf = await iconCover(src, g); how = 'icon'; }
        else { buf = await artOnBlur(src); how = `art ${url.split('/').slice(-2).join('/')}`; }
        break;
      } catch { /* try next */ }
    }
  }
  if (!buf) { buf = await generatedCover(g); how = 'generated cover'; }
  await sharp(buf).webp({ quality: 80, effort: 5 }).toFile(out);
  log(`   image: ${how}`);
}

// a square icon gets a branded cover: gradient, icon and the name
async function iconCover(iconPng, game) {
  const [a, c] = PALETTES[[...game.repo].reduce((s, ch) => s + ch.charCodeAt(0), 0) % PALETTES.length];
  const b = await getBrowser();
  const page = await b.newPage({ viewport: { width: W, height: H } });
  await page.setContent(`<!doctype html><html dir="rtl"><head><meta charset="utf-8">
  <link href="https://fonts.googleapis.com/css2?family=Heebo:wght@900&display=block" rel="stylesheet">
  <style>html,body{margin:0;width:${W}px;height:${H}px;overflow:hidden}
  body{background:radial-gradient(90% 80% at 80% 0%, ${c}cc, transparent 60%),linear-gradient(160deg, ${a}, #120f26 80%);font-family:Heebo,sans-serif;color:#fff;
  display:flex;align-items:center;justify-content:center;gap:70px}
  img{width:300px;height:300px;border-radius:64px;background:rgba(255,255,255,.12);padding:30px;box-sizing:border-box;box-shadow:0 30px 80px rgba(0,0,0,.4)}
  h1{font-size:120px;font-weight:900;margin:0;line-height:1;text-shadow:0 10px 40px rgba(0,0,0,.35)}
  </style></head><body><h1>${game.name}</h1><img src="data:image/png;base64,${iconPng.toString('base64')}"></body></html>`, { waitUntil: 'networkidle' }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  const buf = await page.screenshot({ type: 'png' });
  await page.close();
  return buf;
}

async function makeOgCollage(games) {
  const preferred = (CONFIG.ogPicks || []).map((r) => games.find((g) => g.repo === r)).filter(Boolean);
  const picks = [...new Set([...preferred, ...games.filter((g) => g.type === 'play' && g.status !== 'soon'), ...games])].slice(0, 4);
  const imgs = await Promise.all(picks.map(async (g) => ({ src: `data:image/webp;base64,${(await fs.readFile(path.join(ROOT, g.image))).toString('base64')}`, status: g.status })));
  const RIB = { wip: 'בבנייה', soon: 'בקרוב' };
  const b = await getBrowser();
  const page = await b.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent(`<!doctype html><html dir="rtl"><head><meta charset="utf-8">
  <link href="https://fonts.googleapis.com/css2?family=Heebo:wght@500;900&display=block" rel="stylesheet">
  <style>html,body{margin:0;width:1200px;height:630px;overflow:hidden;background:#0b0a16;font-family:Heebo,sans-serif}
  .grid{position:absolute;inset:0;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;gap:10px;padding:10px}
  .cell{position:relative;overflow:hidden;border-radius:18px}
  .cell img{width:100%;height:100%;object-fit:cover;display:block}
  .cell.wip img{opacity:.85}.cell.soon img{filter:grayscale(1) brightness(.6)}
  .rib{position:absolute;top:30px;left:-52px;width:200px;transform:rotate(-45deg);text-align:center;font:900 22px Heebo,sans-serif;color:#fff;padding:6px 0;box-shadow:0 4px 12px rgba(0,0,0,.35);z-index:2}
  .rib.wip{background:linear-gradient(90deg,#ff9f1a,#ff7a00)}.rib.soon{background:linear-gradient(90deg,#5b6b9a,#46557f)}
  .shade{position:absolute;inset:0;background:radial-gradient(60% 70% at 50% 50%, rgba(11,10,22,.95), rgba(11,10,22,.78) 60%, rgba(11,10,22,.45))}
  .badge{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;gap:10px}
  .logo{display:flex;align-items:center;gap:22px;direction:ltr}
  .mark{width:110px;height:110px;border-radius:30px;background:linear-gradient(135deg,#ff4f7b,#ffb340);display:grid;place-items:center;box-shadow:0 20px 60px rgba(255,90,120,.45)}
  .mark svg{width:70px;height:70px}
  .t{font-size:118px;font-weight:900;letter-spacing:-3px;line-height:1}
  .s{font-size:40px;font-weight:500;opacity:.9}</style></head><body>
  <div class="grid">${imgs.map((i) => `<div class="cell ${i.status}"><img src="${i.src}">${RIB[i.status] ? `<span class="rib ${i.status}">${RIB[i.status]}</span>` : ''}</div>`).join('')}</div><div class="shade"></div>
  <div class="badge"><div class="logo"><div class="mark">${LOGO_SVG}</div><div class="t">IB Games</div></div>
  <div class="s">${games.length} משחקים בעברית, חינם · לשחק בדפדפן או להוריד</div></div></body></html>`, { waitUntil: 'networkidle' }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(IMG_DIR, 'og.jpg'), type: 'jpeg', quality: 82 });
  await page.close();
}

const LOGO_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="7" width="19" height="11" rx="5.5"/><path d="M7 11v3M5.5 12.5h3"/><circle cx="15.5" cy="11.5" r=".9" fill="#fff"/><circle cx="17.8" cy="13.6" r=".9" fill="#fff"/></svg>';

async function makeIcons() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff4f7b"/><stop offset="1" stop-color="#ffb340"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#g)"/><g transform="translate(8 8) scale(2)" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="7" width="19" height="11" rx="5.5"/><path d="M7 11v3M5.5 12.5h3"/><circle cx="15.5" cy="11.5" r=".9" fill="#fff"/><circle cx="17.8" cy="13.6" r=".9" fill="#fff"/></g></svg>`;
  await fs.writeFile(path.join(ROOT, 'favicon.svg'), svg);
  await sharp(Buffer.from(svg), { density: 400 }).resize(180, 180).png().toFile(path.join(ROOT, 'apple-touch-icon.png'));
  await sharp(Buffer.from(svg), { density: 200 }).resize(32, 32).png().toFile(path.join(ROOT, 'favicon-32.png'));
}

// ---------- main ----------
async function main() {
  await fs.mkdir(IMG_DIR, { recursive: true });
  const prevPath = path.join(ROOT, 'games.json');
  const prev = existsSync(prevPath) ? JSON.parse(await fs.readFile(prevPath, 'utf8')) : { games: [] };
  const prevByRepo = Object.fromEntries(prev.games.map((g) => [g.repo, g]));

  // source 2: ibgames.json in any public repo
  const manifests = {};
  let scanned = [];
  try { scanned = await publicRepos(); } catch (e) { log(`repo scan failed (${e.message})`); }
  await Promise.all(scanned.map(async (r) => {
    const m = await readManifest(r.name, r.default_branch || 'HEAD');
    if (m) manifests[r.name] = m;
  }));
  // seed repos may be private or not in the scan – still honour their ibgames.json if readable
  for (const r of CONFIG.seed) if (!CONFIG.overrides[r]?.standalone && !manifests[r] && !scanned.some((x) => x.name === r)) { const m = await readManifest(r); if (m) manifests[r] = m; }
  // source 3: topic
  let tagged = [];
  try { tagged = await topicRepos(); } catch (e) { log(`topic search failed (${e.message})`); }
  const repos = [...new Set([...CONFIG.seed, ...Object.keys(manifests), ...tagged])].filter((r) => !CONFIG.exclude.includes(r));
  log(`${repos.length} candidate repos: ${CONFIG.seed.length} from config, ${Object.keys(manifests).length} with ibgames.json (of ${scanned.length} public repos scanned), ${tagged.length} with topic "${CONFIG.topic}"`);

  const games = [], skipped = ONLY ? (prev.skipped || []).filter((x) => x.repo !== ONLY) : [];
  for (const repo of repos) {
    if (ONLY && repo !== ONLY) { if (prevByRepo[repo]) games.push(prevByRepo[repo]); continue; }
    log(`- ${repo}`);
    let d;
    try { d = await describe(repo, manifests[repo], scanned.find((x) => x.name === repo)); } catch (e) { d = { skip: `שגיאה: ${e.message.slice(0, 120)}` }; }
    if (d.skip) { log(`   skipped: ${d.skip}`); skipped.push({ repo, reason: d.skip }); continue; }
    const g = d.game;
    const before = prevByRepo[repo];
    const needImage = FORCE || ONLY === repo || !existsSync(path.join(ROOT, g.image)) || !before || before.imageStamp !== g.pushedAt;
    if (needImage) await makeImage(d);
    g.imageStamp = needImage ? g.pushedAt : before.imageStamp;
    delete g.pushedAt;
    games.push(g);
  }

  const rank = { ready: 0, wip: 1, soon: 2 };
  games.sort((a, b) => (rank[a.status] ?? 0) - (rank[b.status] ?? 0) || b.updated.localeCompare(a.updated));
  const removed = prev.games.filter((g) => !games.some((x) => x.repo === g.repo));
  for (const g of removed) await fs.rm(path.join(ROOT, g.image), { force: true });

  const listChanged = JSON.stringify(prev.games.map((g) => g.repo).sort()) !== JSON.stringify(games.map((g) => g.repo).sort());
  const anyImage = games.some((g) => g.imageStamp !== prevByRepo[g.repo]?.imageStamp || g.status !== prevByRepo[g.repo]?.status);
  if (FORCE || listChanged || anyImage || !existsSync(path.join(IMG_DIR, 'og.jpg'))) await makeOgCollage(games);
  if (FORCE || !existsSync(path.join(ROOT, 'favicon.svg'))) await makeIcons();

  const out = { site: CONFIG.siteUrl, categories: CONFIG.categories, statuses: STATUSES, count: games.length, games, skipped };
  await fs.writeFile(prevPath, JSON.stringify(out, null, 2) + '\n');
  log(`\n${games.length} games, ${skipped.length} skipped`);
  if (browser) await browser.close();
}

main().catch(async (e) => { console.error(e); if (browser) await browser.close(); process.exit(1); });
