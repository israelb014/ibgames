#!/usr/bin/env node
// Checks the built site with Playwright: 390px and 1440px viewports, no horizontal overflow,
// no overlapping elements inside cards, every image loads, every link answers 200.
// Usage: node scripts/verify.mjs [siteUrl] [--shots dir]   (default: serves the repo folder locally)
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shotsDir = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
let base = args.find((a) => /^https?:/.test(a));
let server;
if (!base) {
  const types = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml' };
  server = http.createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(ROOT, p.endsWith('/') ? p + 'index.html' : p);
    try { const b = await fs.readFile(file); res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' }); res.end(b); }
    catch { res.writeHead(404); res.end(); }
  }).listen(0);
  base = `http://127.0.0.1:${server.address().port}/`;
}

const problems = [];
const browser = await chromium.launch();
for (const vp of [{ width: 390, height: 844, name: 'mobile' }, { width: 1440, height: 900, name: 'desktop' }]) {
  const page = await browser.newPage({ viewport: vp, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('requestfailed', (r) => { if (!/fonts\.(googleapis|gstatic)/.test(r.url())) errors.push(`failed ${r.url()}`); });
  // test-only: add one synthetic "soon" game so the not-clickable card is always exercised
  await page.route('**/games.json', async (route) => {
    const res = await route.fetch(); const j = await res.json();
    if (!j.games.some((g) => g.status === 'soon')) j.games.push({ ...j.games[0], repo: '__soon_check', name: 'בדיקת בקרוב', status: 'soon', type: 'soon', url: null, platforms: [] });
    await route.fulfill({ json: j });
  });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForSelector('.card');
  // load lazy images: scroll through the page
  await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 400) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); } window.scrollTo(0, 0); });
  await page.waitForTimeout(1500);
  const r = await page.evaluate(() => {
    const out = { overflow: document.documentElement.scrollWidth > window.innerWidth + 1, broken: [], overlaps: [], cards: 0 };
    const cards = [...document.querySelectorAll('.card')];
    out.cards = cards.length;
    for (const img of document.querySelectorAll('img')) if (!img.complete || img.naturalWidth === 0) out.broken.push(img.getAttribute('src'));
    const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    for (const c of cards) {
      const parts = ['.thumb', 'h2', 'p', '.plats', '.btn'].map((s) => [s, c.querySelector(s)?.getBoundingClientRect()]);
      for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
        if (parts[i][1] && parts[j][1] && hit(parts[i][1], parts[j][1])) out.overlaps.push(`${c.querySelector('h2').textContent}: ${parts[i][0]} × ${parts[j][0]}`);
      }
      const rc = c.getBoundingClientRect();
      if (rc.right > window.innerWidth + 1 || rc.left < -1) out.overlaps.push(`${c.querySelector('h2').textContent}: card outside viewport`);
    }
    for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
      if (hit(cards[i].getBoundingClientRect(), cards[j].getBoundingClientRect())) out.overlaps.push(`cards ${i} × ${j}`);
    }
    // header pieces
    const logo = document.querySelector('.logo').getBoundingClientRect(), search = document.querySelector('.search').getBoundingClientRect();
    if (hit(logo, search)) out.overlaps.push('header: logo × search');
    return out;
  });
  console.log(`${vp.name} ${vp.width}px: ${r.cards} cards, overflow=${r.overflow}, broken images=${r.broken.length}, overlaps=${r.overlaps.length}, js errors=${errors.length}`);
  if (r.overflow) problems.push(`${vp.name}: horizontal overflow`);
  r.broken.forEach((b) => problems.push(`${vp.name}: image not loaded ${b}`));
  r.overlaps.forEach((o) => problems.push(`${vp.name}: overlap ${o}`));
  errors.forEach((e) => problems.push(`${vp.name}: ${e}`));
  // search + chips work
  await page.fill('#q', 'דוראק'); await page.waitForTimeout(200);
  const n1 = await page.locator('.card').count();
  if (n1 !== 1) problems.push(`${vp.name}: search "דוראק" shows ${n1} cards`);
  await page.fill('#q', ''); await page.click('.chip[data-cat="קלפים ולוח"]'); await page.waitForTimeout(200);
  const n2 = await page.locator('.card').count();
  if (n2 < 1) problems.push(`${vp.name}: category chip shows nothing`);
  await page.click('.chip[data-cat="all"]'); await page.waitForTimeout(900);

  // statuses: ribbons, clickability, sorting, status chips
  const st = await page.evaluate(() => {
    const out = { bad: [], counts: {}, order: [] };
    for (const c of document.querySelectorAll('.card')) {
      const s = ['ready', 'wip', 'soon'].find((x) => c.classList.contains('s-' + x));
      out.counts[s] = (out.counts[s] || 0) + 1; out.order.push(s);
      const name = c.querySelector('h2').textContent, rib = c.querySelector('.ribbon span'), img = c.querySelector('.thumb img');
      const thumb = c.querySelector('.thumb').getBoundingClientRect();
      if (s === 'ready' && rib) out.bad.push(`${name}: ready card has a ribbon`);
      if (s !== 'ready') {
        if (!rib) { out.bad.push(`${name}: no ribbon`); continue; }
        const want = s === 'wip' ? 'בבנייה' : 'בקרוב';
        if (rib.textContent.trim() !== want) out.bad.push(`${name}: ribbon says "${rib.textContent}"`);
        const rr = rib.getBoundingClientRect(), cx = (rr.left + rr.right) / 2, cy = (rr.top + rr.bottom) / 2;
        if (!(rr.width > 20 && cx > thumb.left && cx < thumb.left + thumb.width / 3 && cy > thumb.top && cy < thumb.top + thumb.height / 3)) out.bad.push(`${name}: ribbon not in the top-left corner`);
        if (document.elementFromPoint(cx, cy)?.closest('.ribbon') == null && cy > 0 && cy < innerHeight) out.bad.push(`${name}: ribbon hidden under something`);
      }
      if (s === 'wip') {
        if (c.tagName !== 'A' || !c.getAttribute('href')) out.bad.push(`${name}: wip card is not a link`);
        if (Math.abs(parseFloat(getComputedStyle(img).opacity) - 0.85) > 0.02) out.bad.push(`${name}: wip image opacity ${getComputedStyle(img).opacity}`);
      }
      if (s === 'soon') {
        if (c.tagName === 'A' || c.querySelector('a,.btn')) out.bad.push(`${name}: soon card is clickable`);
        if (getComputedStyle(c).cursor !== 'default') out.bad.push(`${name}: soon cursor ${getComputedStyle(c).cursor}`);
        if (!/grayscale/.test(getComputedStyle(img).filter)) out.bad.push(`${name}: soon image not grayscale`);
      }
      if (s === 'ready' && (c.tagName !== 'A' || !c.querySelector('.btn'))) out.bad.push(`${name}: ready card not clickable`);
    }
    const rank = { ready: 0, wip: 1, soon: 2 };
    for (let i = 1; i < out.order.length; i++) if (rank[out.order[i]] < rank[out.order[i - 1]]) { out.bad.push('cards not sorted ready → wip → soon'); break; }
    return out;
  });
  console.log(`   statuses: ${JSON.stringify(st.counts)}`);
  st.bad.forEach((b) => problems.push(`${vp.name}: ${b}`));
  for (const s of ['ready', 'wip', 'soon']) {
    const chip = page.locator(`.chip[data-status="${s}"]`);
    if (!(await chip.count())) { if (st.counts[s]) problems.push(`${vp.name}: chip ${s} missing`); continue; }
    if (!st.counts[s]) problems.push(`${vp.name}: chip ${s} shown with 0 games`);
    await chip.click(); await page.waitForTimeout(300);
    const shown = await page.locator('.card').count(), right = await page.locator(`.card.s-${s}`).count();
    if (shown !== st.counts[s] || right !== shown) problems.push(`${vp.name}: chip ${s} shows ${shown} cards (${right} with that status, expected ${st.counts[s]})`);
  }
  await page.click('.chip[data-status="all"]'); await page.waitForTimeout(300);
  // a wip card opens a new tab; a soon card does nothing
  const wip = page.locator('.card.s-wip').first();
  if (await wip.count()) {
    await wip.scrollIntoViewIfNeeded();
    const pop = page.context().waitForEvent('page', { timeout: 8000 }).catch(() => null);
    await wip.click(); const tab = await pop;
    if (!tab) problems.push(`${vp.name}: clicking a wip card opened nothing`); else await tab.close();
  }
  const soon = page.locator('.card.s-soon').first();
  if (await soon.count()) {
    await soon.scrollIntoViewIfNeeded();
    const url = page.url();
    const pop = page.context().waitForEvent('page', { timeout: 2000 }).catch(() => null);
    await soon.click(); const tab = await pop;
    if (tab || page.url() !== url) problems.push(`${vp.name}: clicking a soon card navigated`);
  }
  await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(300);
  if (shotsDir) {
    await fs.mkdir(shotsDir, { recursive: true });
    await page.screenshot({ path: path.join(shotsDir, `${vp.name}.png`), fullPage: vp.name === 'desktop' });
    await page.screenshot({ path: path.join(shotsDir, `${vp.name}-full.png`), fullPage: true });
  }
  await page.close();
}
await browser.close();

// every link on the page + every game link answers 200
const games = JSON.parse(await fs.readFile(path.join(ROOT, 'games.json'), 'utf8')).games;
const urls = new Set(['https://ib-fix.com', ...games.flatMap((g) => [g.url, g.repoUrl]).filter(Boolean)]);
for (const u of urls) {
  let status = 0;
  for (let i = 0; i < 3 && status !== 200; i++) {
    try { status = (await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'Mozilla/5.0 ibgames-verify' } })).status; } catch { status = 0; }
  }
  console.log(`${status} ${u}`);
  if (status !== 200 && u === 'https://ib-fix.com') console.log('   warning: ib-fix.com (external site in the footer) is not answering 200');
  else if (status !== 200) problems.push(`link ${status}: ${u}`);
}
server?.close();
if (problems.length) { console.log('\nPROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('\nall checks passed');
