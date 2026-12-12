#!/usr/bin/env node
// Checks the built site with Playwright at 390px and 1440px: store-style category rows (order, RTL start,
// sideways scroll + snap, peek, arrows), card parts, popup, search grid, "הכל" view + Back, status ribbons,
// page height on a phone, every image loads, every game link answers 200.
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
const CONFIG_CATS = JSON.parse(await fs.readFile(path.join(ROOT, 'games.config.json'), 'utf8')).categories;
const browser = await chromium.launch();
for (const vp of [{ width: 390, height: 844, name: 'mobile', touch: true }, { width: 1440, height: 900, name: 'desktop', touch: false }]) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1, hasTouch: vp.touch, isMobile: vp.touch });
  const page = await ctx.newPage();
  const P = (m) => problems.push(`${vp.name}: ${m}`);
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
  await page.waitForSelector('.row .card');
  const games = await page.evaluate(() => fetch('games.json').then((r) => r.json()).then((j) => j.games));

  // load every lazy image: scroll the page and each row to its end
  await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let y = 0; y < document.body.scrollHeight; y += 300) { window.scrollTo(0, y); await sleep(50); }
    for (const t of document.querySelectorAll('.track')) { t.scrollIntoView({ block: 'center' }); for (let x = 0; x <= t.scrollWidth; x += 250) { t.scrollLeft = -x; await sleep(40); } t.scrollLeft = 0; }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(1500);

  const r = await page.evaluate(({ CATS }) => {
    const out = { overflow: document.documentElement.scrollWidth > window.innerWidth + 1, broken: [], bad: [], rows: [], height: document.documentElement.scrollHeight };
    for (const img of document.querySelectorAll('#rows img')) if (!img.complete || img.naturalWidth === 0) out.broken.push(img.getAttribute('src'));
    const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    for (const row of document.querySelectorAll('.row')) {
      const title = row.querySelector('h2').textContent.replace(/\d+$/, '').trim();
      const n = +row.querySelector('h2 .n').textContent;
      const track = row.querySelector('.track'), cards = [...track.querySelectorAll('.card')];
      out.rows.push(title);
      if (cards.length !== n) out.bad.push(`row ${title}: count says ${n}, shows ${cards.length}`);
      if (!row.querySelector('.all')) out.bad.push(`row ${title}: no "הכל" link`);
      const head = row.querySelector('h2').getBoundingClientRect(), all = row.querySelector('.all').getBoundingClientRect();
      if (!(head.left > all.right)) out.bad.push(`row ${title}: title is not right of "הכל"`);
      const cs = getComputedStyle(track);
      if (!/x/.test(cs.scrollSnapType) || cs.overflowX !== 'auto') out.bad.push(`row ${title}: track not a snapping horizontal scroller`);
      if (cards[0] && getComputedStyle(cards[0]).scrollSnapAlign.indexOf('start') < 0) out.bad.push(`row ${title}: cards do not snap`);
      if (track.offsetHeight - track.clientHeight > 0 && getComputedStyle(track).scrollbarWidth !== 'none') out.bad.push(`row ${title}: scrollbar visible`);
      // RTL: the first card sits at the right edge of the row
      const tr = track.getBoundingClientRect(), c0 = cards[0].getBoundingClientRect();
      if (Math.abs((tr.right - parseFloat(cs.paddingRight)) - c0.right) > 2) out.bad.push(`row ${title}: first card not at the right edge`);
      // peek: when the row overflows, a card is cut by the row's left edge
      if (track.scrollWidth > track.clientWidth + 2 && !cards.some((c) => { const b = c.getBoundingClientRect(); return b.left < tr.left && b.right > tr.left + 8; }))
        out.bad.push(`row ${title}: next card does not peek in`);
      for (const c of cards) {
        const name = c.querySelector('.name');
        if (c.querySelector('p')) out.bad.push(`${name.textContent}: card shows a description`);
        if (getComputedStyle(name).textOverflow !== 'ellipsis' || getComputedStyle(name).whiteSpace !== 'nowrap') out.bad.push(`${name.textContent}: name is not one line with ellipsis`);
        const parts = ['.thumb', '.name', '.meta'].map((s) => [s, c.querySelector(s)?.getBoundingClientRect()]);
        if (parts.some((p) => !p[1])) { out.bad.push(`${name.textContent}: card is missing a part`); continue; }
        for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) if (hit(parts[i][1], parts[j][1])) out.bad.push(`${name.textContent}: ${parts[i][0]} × ${parts[j][0]}`);
        const th = parts[0][1];
        if (Math.abs(th.width / th.height - 16 / 9) > 0.03) out.bad.push(`${name.textContent}: image not 16:9`);
      }
      for (let i = 1; i < cards.length; i++) if (hit(cards[i - 1].getBoundingClientRect(), cards[i].getBoundingClientRect())) out.bad.push(`row ${title}: cards ${i - 1} × ${i} overlap`);
      out.cardW = out.cardW || cards[0].getBoundingClientRect().width;
    }
    const logo = document.querySelector('.logo').getBoundingClientRect(), search = document.querySelector('.search').getBoundingClientRect();
    if (hit(logo, search)) out.bad.push('header: logo × search');
    if (getComputedStyle(document.querySelector('header')).position !== 'sticky') out.bad.push('header is not sticky');
    if (document.querySelector('[data-status], .status-row')) out.bad.push('status filter row still exists');
    return out;
  }, { CATS: CONFIG_CATS });

  // row order: חדשים, then every category with games in config order
  const wantRows = ['חדשים', ...CONFIG_CATS.filter((c) => games.some((g) => g.category === c))];
  if (JSON.stringify(r.rows) !== JSON.stringify(wantRows)) P(`rows ${JSON.stringify(r.rows)} – expected ${JSON.stringify(wantRows)}`);
  const newCount = await page.locator('.row[data-row="new"] .card').count();
  if (newCount !== Math.min(10, games.filter((g) => g.status !== 'soon' && g.url).length)) P(`"חדשים" shows ${newCount} cards`);
  const wantW = vp.touch ? vp.width * 0.62 : 280;
  if (Math.abs(r.cardW - wantW) > wantW * 0.06) P(`card width ${Math.round(r.cardW)}px, expected ≈${Math.round(wantW)}px`);
  const screens = r.height / vp.height;
  console.log(`${vp.name} ${vp.width}px: ${r.rows.length} rows, card ${Math.round(r.cardW)}px, page ${r.height}px = ${screens.toFixed(2)} screens, overflow=${r.overflow}, broken images=${r.broken.length}, problems=${r.bad.length}, js errors=${errors.length}`);
  if (vp.touch && screens > 2.4) P(`page is ${screens.toFixed(2)} screens tall (goal ≈2)`);
  if (r.overflow) P('horizontal overflow');
  r.broken.forEach((b) => P(`image not loaded ${b}`));
  r.bad.forEach(P);
  errors.forEach(P);

  // sideways scrolling in RTL: swipe / arrow moves the first row towards the left (negative scrollLeft)
  const track = page.locator('.row').nth(1).locator('.track');
  const before = await track.evaluate((t) => t.scrollLeft);
  if (vp.touch) {
    const box = await track.boundingBox();
    // a real finger swipe from left to right (in RTL that reveals the next cards)
    const cdp = await ctx.newCDPSession(page), y = Math.round(box.y + 60), x0 = 100;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
    for (let i = 1; i <= 12; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + 200 * i / 12, y }] }); await page.waitForTimeout(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    if (await page.locator('#pop.open').count()) P('a swipe opened the popup');
  } else {
    await track.hover();
    await page.waitForTimeout(400);
    const next = page.locator('.row').nth(1).locator('.arrow.next');
    if (!(await next.isVisible())) P('desktop: "next" arrow not visible on hover');
    else await next.click();
    if (!(await page.locator('.row').nth(1).locator('.arrow.prev').isHidden())) P('"prev" arrow shown at the start of the row');
  }
  await page.waitForTimeout(900);
  const after = await track.evaluate((t) => t.scrollLeft);
  if (!(after < before - 50)) P(`row did not scroll sideways in RTL (scrollLeft ${before} → ${after})`);
  const snapped = await track.evaluate((t) => { const tr = t.getBoundingClientRect(), pad = parseFloat(getComputedStyle(t).scrollPaddingRight) || 0;
    return [...t.querySelectorAll('.card')].some((c) => Math.abs(c.getBoundingClientRect().right - (tr.right - pad)) < 3); });
  if (!snapped) P('row did not stop on a card edge (scroll-snap)');
  if (!vp.touch) {
    await page.waitForTimeout(300);
    if (!(await page.locator('.row').nth(1).locator('.arrow.prev').isVisible())) P('"prev" arrow missing after scrolling');
  }
  await track.evaluate((t) => { t.scrollLeft = 0; });

  // popup: hover 600ms (desktop) / long-press (phone) shows description + buttons; a plain tap does not
  const card = page.locator('.row').nth(1).locator('.card').first();
  await card.scrollIntoViewIfNeeded();
  if (vp.touch) {
    await card.evaluate(async (c) => {
      const r = c.getBoundingClientRect(), o = { bubbles: true, pointerType: 'touch', clientX: r.left + 30, clientY: r.top + 30, isPrimary: true };
      c.dispatchEvent(new PointerEvent('pointerdown', o)); await new Promise((res) => setTimeout(res, 700)); c.dispatchEvent(new PointerEvent('pointerup', o));
    });
  } else {
    await card.hover(); await page.waitForTimeout(250);
    if (await page.locator('#pop.open').count()) P('popup opened before 600ms of hover');
    await page.waitForTimeout(700);
  }
  const pop = await page.evaluate(() => { const p = document.querySelector('#pop.open'); return p && { desc: p.querySelector('p')?.textContent || '', btns: p.querySelectorAll('.btn').length, inView: (() => { const r = p.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })() }; });
  if (!pop) P('popup did not open'); else {
    if (pop.desc.length < 10) P('popup has no description');
    if (!pop.btns) P('popup has no play/download button');
    if (!pop.inView) P('popup is outside the screen');
  }
  if (vp.touch) await page.click('#scrim', { position: { x: 10, y: 10 } }); else await page.mouse.move(2, 2);
  await page.waitForTimeout(400);
  if (await page.locator('#pop.open').count()) P('popup did not close');

  // search: rows replaced by one grid; clearing brings the rows back
  await page.fill('#q', 'דוראק'); await page.waitForTimeout(250);
  const s1 = await page.evaluate(() => ({ rows: getComputedStyle(document.getElementById('rows')).display, n: document.querySelectorAll('#resultsGrid .card').length }));
  if (s1.rows !== 'none' || s1.n !== 1) P(`search "דוראק": rows ${s1.rows}, ${s1.n} results`);
  await page.fill('#q', 'zzzzqqq'); await page.waitForTimeout(200);
  if (!(await page.locator('#empty').isVisible())) P('search with no results shows no message');
  await page.fill('#q', ''); await page.waitForTimeout(250);
  if (!(await page.locator('#rows').isVisible()) || (await page.locator('#results').isVisible())) P('clearing the search did not bring the rows back');

  // "הכל" opens the full-screen category view (hash), a compact grid, and Back closes it
  const cat = wantRows[1];
  await page.locator(`.row[data-row="${cat}"] .all`).click(); await page.waitForTimeout(500);
  const cv = await page.evaluate(() => { const v = document.getElementById('catView'), cards = [...v.querySelectorAll('.card')];
    const tops = cards.map((c) => Math.round(c.getBoundingClientRect().top)); const perRow = tops.filter((t) => t === tops[0]).length;
    return { open: v.classList.contains('open'), hash: decodeURIComponent(location.hash), n: cards.length, perRow, title: document.getElementById('cvTitle').textContent }; });
  const catCount = games.filter((g) => g.category === cat).length;
  if (!cv.open || cv.hash !== `#cat=${cat}` || cv.title !== cat) P(`"הכל" view: ${JSON.stringify(cv)}`);
  if (cv.n !== catCount) P(`"הכל" view shows ${cv.n} of ${catCount}`);
  const wantPer = vp.touch ? [2, 2] : [4, 5];
  if (cv.n >= wantPer[0] && (cv.perRow < wantPer[0] || cv.perRow > wantPer[1])) P(`"הכל" grid has ${cv.perRow} per row`);
  if (shotsDir) { await fs.mkdir(shotsDir, { recursive: true }); await page.screenshot({ path: path.join(shotsDir, `${vp.name}-category.png`) }); }
  await page.goBack(); await page.waitForTimeout(500);
  if (await page.locator('#catView.open').count()) P('browser Back did not close the category view');
  await page.locator(`.row[data-row="${cat}"] .all`).click(); await page.waitForTimeout(400);
  await page.click('#cvBack'); await page.waitForTimeout(500);
  if (await page.locator('#catView.open').count() || /cat=/.test(page.url())) P('back button did not close the category view');

  // statuses: ribbons, clickability, grayscale for soon
  const st = await page.evaluate(() => {
    const out = { bad: [], counts: {} };
    for (const c of document.querySelectorAll('#rows .row:not([data-row="new"]) .card')) {
      const s = ['ready', 'wip', 'soon'].find((x) => c.classList.contains('s-' + x));
      out.counts[s] = (out.counts[s] || 0) + 1;
      const name = c.querySelector('.name').textContent, rib = c.querySelector('.ribbon span'), img = c.querySelector('.thumb img');
      const thumb = c.querySelector('.thumb').getBoundingClientRect(), meta = c.querySelector('.meta').textContent;
      if (!c.querySelector('.meta svg')) out.bad.push(`${name}: no category icon`);
      if (s === 'ready' && rib) out.bad.push(`${name}: ready card has a ribbon`);
      if (s !== 'ready') {
        const want = s === 'wip' ? 'בבנייה' : 'בקרוב';
        if (!meta.includes(want)) out.bad.push(`${name}: status not shown under the name`);
        if (!rib) { out.bad.push(`${name}: no ribbon`); continue; }
        if (rib.textContent.trim() !== want) out.bad.push(`${name}: ribbon says "${rib.textContent}"`);
        const rr = rib.getBoundingClientRect(), cx = (rr.left + rr.right) / 2, cy = (rr.top + rr.bottom) / 2;
        if (!(rr.width > 20 && cx > thumb.left && cx < thumb.left + thumb.width / 3 && cy > thumb.top && cy < thumb.top + thumb.height / 2)) out.bad.push(`${name}: ribbon not in the top-left corner`);
      }
      if (s === 'wip') {
        if (c.tagName !== 'A' || !c.getAttribute('href')) out.bad.push(`${name}: wip card is not a link`);
        if (Math.abs(parseFloat(getComputedStyle(img).opacity) - 0.85) > 0.02) out.bad.push(`${name}: wip image opacity ${getComputedStyle(img).opacity}`);
      }
      if (s === 'soon') {
        if (c.tagName === 'A' || c.querySelector('a')) out.bad.push(`${name}: soon card is clickable`);
        if (getComputedStyle(c).cursor !== 'default') out.bad.push(`${name}: soon cursor ${getComputedStyle(c).cursor}`);
        if (!/grayscale/.test(getComputedStyle(img).filter)) out.bad.push(`${name}: soon image not grayscale`);
      }
      if (s === 'ready' && (c.tagName !== 'A' || c.target !== '_blank')) out.bad.push(`${name}: ready card does not open the game`);
    }
    return out;
  });
  console.log(`   statuses: ${JSON.stringify(st.counts)}`);
  st.bad.forEach(P);
  // a tap on a card opens the game in a new tab; a soon card does nothing
  for (const sel of ['.card.s-ready', '.card.s-wip']) {
    const c = page.locator(`#rows .row:not([data-row="new"]) ${sel}`).first();
    if (!(await c.count())) continue;
    await c.scrollIntoViewIfNeeded();
    const pop2 = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
    if (vp.touch) await c.tap(); else await c.click();
    const tab = await pop2;
    if (!tab) P(`tapping ${sel} opened nothing`); else await tab.close();
    await page.keyboard.press('Escape');
  }
  const soon = page.locator('#rows .card.s-soon').first();
  if (await soon.count()) {
    await soon.scrollIntoViewIfNeeded();
    const url = page.url();
    const pop3 = ctx.waitForEvent('page', { timeout: 2000 }).catch(() => null);
    await soon.click(); const tab = await pop3;
    if (tab || page.url() !== url) P('clicking a soon card navigated');
  }
  // "הכל במסך אחד": every game on one screen, no scrolling, remembered, Back works
  await page.keyboard.press('Escape'); await page.mouse.move(1, 1);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.click('#viewBtn'); await page.waitForTimeout(900);
  const home = await homeCheck(page, games.length);
  console.log(`   one-screen view: ${home.layout}, names ${home.noname ? 'hidden' : `${home.font}px`}`);
  home.bad.forEach((b) => P(`one-screen view: ${b}`));
  if (!/#all$/.test(page.url())) P('one-screen view: URL hash is not #all');
  if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${vp.name}-all.png`) });
  // search inside the view: only matches, bigger tiles
  await page.fill('#q', 'קפיצה'); await page.waitForTimeout(500);
  const hs = await homeCheck(page, games.filter((g) => /קפיצה/.test(`${g.name} ${g.desc}`)).length);
  hs.bad.forEach((b) => P(`one-screen search: ${b}`));
  if (!(hs.size > home.size)) P(`one-screen search: tiles not bigger (${home.size} → ${hs.size})`);
  await page.fill('#q', ''); await page.waitForTimeout(400);
  // tap a tile opens the game; hover / long-press opens the popup
  const t1 = page.locator('#homeGrid .tile.s-ready').first();
  const tabP = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
  if (vp.touch) await t1.tap(); else await t1.click();
  const tab1 = await tabP; if (!tab1) P('one-screen view: tapping a tile opened nothing'); else await tab1.close();
  if (vp.touch) {
    await t1.evaluate(async (c) => { const r = c.getBoundingClientRect(), o = { bubbles: true, pointerType: 'touch', clientX: r.left + 10, clientY: r.top + 10, isPrimary: true };
      c.dispatchEvent(new PointerEvent('pointerdown', o)); await new Promise((res) => setTimeout(res, 700)); c.dispatchEvent(new PointerEvent('pointerup', o)); });
  } else { await page.mouse.move(1, 1); await t1.hover(); await page.waitForTimeout(900); }
  if (!(await page.locator('#pop.open').count())) P('one-screen view: popup did not open');
  await page.keyboard.press('Escape'); await page.mouse.move(1, 1);
  // remembered after a reload; the button returns to the rows; Back returns to the view
  await page.goto(base, { waitUntil: 'networkidle' }); await page.waitForTimeout(700);
  if (!(await page.evaluate(() => document.body.classList.contains('homeview') && location.hash === '#all'))) P('one-screen view not remembered after reload');
  await page.click('#viewBtn'); await page.waitForTimeout(500);
  if (await page.evaluate(() => document.body.classList.contains('homeview') || !document.getElementById('rows').offsetHeight)) P('second tap did not return to the rows');
  await page.click('#viewBtn'); await page.waitForTimeout(500);
  await page.goBack(); await page.waitForTimeout(500);
  if (await page.evaluate(() => document.body.classList.contains('homeview'))) P('browser Back did not leave the one-screen view');
  await page.goto(base, { waitUntil: 'networkidle' }); await page.waitForTimeout(500);
  if (await page.evaluate(() => document.body.classList.contains('homeview'))) P('rows choice not remembered after reload');

  // close anything the checks left open, then rewind every row for the screenshots
  await page.mouse.move(1, 1); await page.keyboard.press('Escape');
  await page.evaluate(() => { document.querySelectorAll('.track').forEach((t) => { t.scrollLeft = 0; }); window.scrollTo(0, 0); }); await page.waitForTimeout(500);
  if (shotsDir) {
    await page.screenshot({ path: path.join(shotsDir, `${vp.name}.png`) });
    await page.screenshot({ path: path.join(shotsDir, `${vp.name}-full.png`), fullPage: true });
  }
  await ctx.close();
}

// one-screen view checks: no scroll at all, every tile fully on screen below the header, squares, no overlaps, names ≥ 9px or hidden
async function homeCheck(page, expected) {
  return page.evaluate((expected) => {
    const out = { bad: [] }, de = document.documentElement, home = document.getElementById('home');
    if (de.scrollHeight > innerHeight || de.scrollWidth > de.clientWidth) out.bad.push(`page scrolls (${de.scrollWidth}×${de.scrollHeight} in ${de.clientWidth}×${innerHeight})`);
    if (home.scrollHeight > home.clientHeight + 1 || home.scrollWidth > home.clientWidth + 1) out.bad.push('view itself scrolls');
    const tiles = [...document.querySelectorAll('#homeGrid .tile')];
    if (tiles.length !== expected) out.bad.push(`${tiles.length} tiles, expected ${expected}`);
    const hb = document.querySelector('header').getBoundingClientRect().bottom;
    out.noname = home.classList.contains('noname'); out.layout = home.dataset.layout;
    const rects = tiles.map((t) => t.getBoundingClientRect());
    tiles.forEach((t, i) => {
      const r = rects[i], th = t.querySelector('.thumb').getBoundingClientRect(), nm = t.querySelector('.name');
      const label = t.getAttribute('title');
      if (r.top < hb - 0.5 || r.bottom > innerHeight + 0.5 || r.left < -0.5 || r.right > de.clientWidth + 0.5) out.bad.push(`${label}: not fully visible`);
      if (Math.abs(th.width - th.height) > 1) out.bad.push(`${label}: tile not square`);
      if (!out.noname) {
        const fs = parseFloat(getComputedStyle(nm).fontSize); out.font = fs;
        if (fs < 9) out.bad.push(`${label}: name ${fs}px`);
        if (getComputedStyle(nm).textOverflow !== 'ellipsis' || nm.getBoundingClientRect().bottom > innerHeight + 0.5) out.bad.push(`${label}: name cut or not one line`);
      } else if (nm.offsetHeight) out.bad.push(`${label}: name shown although names are hidden`);
      const st = ['wip', 'soon'].find((x) => t.classList.contains('s-' + x));
      if (st && !t.querySelector('.ribbon')) out.bad.push(`${label}: no ${st} badge`);
    });
    const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) if (hit(rects[i], rects[j])) { out.bad.push(`tiles ${i} × ${j} overlap`); i = rects.length; break; }
    out.size = rects[0] ? Math.round(rects[0].width) : 0;
    return out;
  }, expected);
}

// stress: 6× the games (tiny tiles, names hidden) still fit on one screen at both sizes
for (const vp of [{ width: 390, height: 844, name: 'mobile' }, { width: 1440, height: 900, name: 'desktop' }]) {
  const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
  await page.route('**/games.json', async (route) => {
    const j = await (await route.fetch()).json(); const one = j.games; j.games = [];
    for (let k = 0; k < 6; k++) j.games.push(...one.map((g) => ({ ...g, repo: `${g.repo}~${k}` })));
    await route.fulfill({ json: j });
  });
  await page.goto(base + '#all', { waitUntil: 'networkidle' }); await page.waitForTimeout(1500);
  const n = await page.evaluate(() => fetch('games.json').then((r) => r.json()).then((j) => j.games.length));
  const r = await homeCheck(page, n);
  console.log(`${vp.name} one-screen stress (${n} games): ${r.layout}, names ${r.noname ? 'hidden' : `${r.font}px`}, problems=${r.bad.length}`);
  r.bad.slice(0, 5).forEach((b) => problems.push(`${vp.name} stress: ${b}`));
  // rotate / resize: still fits
  await page.setViewportSize({ width: vp.height, height: vp.width }); await page.waitForTimeout(600);
  const r2 = await homeCheck(page, n);
  r2.bad.slice(0, 5).forEach((b) => problems.push(`${vp.name} rotated: ${b}`));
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
