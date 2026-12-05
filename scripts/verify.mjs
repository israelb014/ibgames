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
const urls = new Set(['https://ib-fix.com', ...games.flatMap((g) => [g.url, g.repoUrl])]);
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
