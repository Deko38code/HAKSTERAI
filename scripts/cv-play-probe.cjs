#!/usr/bin/env node
/**
 * CineVault playback probe.
 * Opens the public site, plays a real title, then inspects every provider
 * frame for an actually-decoding <video> (puppeteer can evaluate in
 * cross-origin frames, which page JS cannot).
 *
 * Usage: node cv-play-probe.js [url] [title-substring]
 */
const puppeteer = require('/home/ghost/haksterAi/node_modules/puppeteer');
const CHROME = process.env.PROBE_CHROME || '/usr/bin/google-chrome';

const URL = process.argv[2] || 'https://flixchill.link';
const TITLE = process.argv[3] || 'John Wick';

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    userDataDir: '/tmp/cvprobe-' + process.pid,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
           '--disable-blink-features=AutomationControlled', '--window-size=1280,900'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 160)));

  console.log('== load', URL);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Wait for real (non-skeleton) cards.
  await page.waitForFunction(() => {
    const c = [...document.querySelectorAll('.movie-card')].filter(e => !e.classList.contains('skeleton'));
    return c.length > 5;
  }, { timeout: 60000 });
  const cardCount = await page.evaluate(() =>
    [...document.querySelectorAll('.movie-card')].filter(e => !e.classList.contains('skeleton')).length);
  console.log('== cards', cardCount);

  // Try to find the requested title via search; else first real card.
  let clicked = null;
  const search = await page.$('input[type="search"], #search, .search-input, input[placeholder*="earch" i]');
  if (search && TITLE) {
    await search.click({ clickCount: 3 });
    await search.type(TITLE, { delay: 20 });
    await sleep(2500);
  }
  clicked = await page.evaluate((t) => {
    const cards = [...document.querySelectorAll('.movie-card')].filter(e => !e.classList.contains('skeleton'));
    const norm = s => (s || '').toLowerCase();
    const hit = cards.find(c => norm(c.textContent).includes(t.toLowerCase())) || cards[0];
    if (!hit) return null;
    const label = (hit.textContent || '').trim().slice(0, 60);
    hit.click();
    return label;
  }, TITLE);
  console.log('== clicked', JSON.stringify(clicked));
  await sleep(6000);

  // Find and press a play/watch control if the detail drawer needs it.
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button,a,div[role="button"]')];
    const b = btns.find(x => /watch now|play|watch/i.test((x.textContent || '').trim()));
    if (b) b.click();
  });
  await sleep(9000);

  async function snapshot(label) {
    const frames = page.frames().filter(f => f !== page.mainFrame());
    const out = [];
    for (const f of frames) {
      let info = { url: f.url().slice(0, 120), video: null, gate: null, text: '' };
      try {
        info.video = await f.evaluate(() => {
          const v = document.querySelector('video');
          if (!v) return null;
          return { rs: v.readyState, dur: Math.round(v.duration || 0), t: Math.round(v.currentTime || 0), paused: v.paused };
        });
      } catch (e) { info.video = 'ERR ' + String(e).slice(0, 60); }
      try {
        info.text = await f.evaluate(() => (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 200));
      } catch (e) {}
      if (/ad ?block|unlock|disable your adblock|install/i.test(info.text)) info.gate = info.text.slice(0, 120);
      out.push(info);
    }
    console.log(`\n-- ${label} :: ${out.length} frame(s)`);
    for (const o of out) console.log('   ', JSON.stringify(o));
    return out;
  }

  await snapshot('after click');

  // If nothing plays, drive the app's own source loader across candidates.
  const hasLoader = await page.evaluate(() => typeof window.loadPlayerSource === 'function');
  console.log('\n== loadPlayerSource exposed:', hasLoader);

  const candidates = ['vidlink', 'vidsrcsu', 'smashy', 'vidsrcpm', 'vidsrc2', 'vidnest'];
  for (const key of candidates) {
    if (!hasLoader) break;
    const ok = await page.evaluate((k) => { try { window.loadPlayerSource(k); return true; } catch (e) { return String(e).slice(0, 80); } }, key);
    await sleep(8000);
    const snap = await snapshot('source=' + key + ' (' + ok + ')');
    const playing = snap.some(s => s.video && typeof s.video === 'object' && s.video.rs >= 2 && s.video.dur > 60);
    console.log('   => PLAYING:', playing);
    if (playing) break;
  }

  // Report the visible state too (spinner / error copy).
  const ui = await page.evaluate(() => {
    const t = document.body.innerText || '';
    return {
      spinner: !!document.querySelector('.spinner,.loading,.cv-spinner,[class*="spinner"]'),
      text: t.replace(/\s+/g, ' ').slice(0, 280),
    };
  });
  console.log('\n== UI', JSON.stringify(ui));
  console.log('== pageerrors', errors.length, errors.slice(0, 5));

  await page.screenshot({ path: '/tmp/cv-probe.png' }).catch(() => {});
  await browser.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
