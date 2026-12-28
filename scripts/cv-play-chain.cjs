#!/usr/bin/env node
/**
 * CineVault playback chain probe.
 * Records the app's own "TRYING <provider>" status over time plus each
 * provider frame's real <video> state, so we can see where the chain ends.
 *
 * Usage: node cv-play-chain.cjs [url] [title-substring] [seconds]
 */
const puppeteer = require('/home/ghost/haksterAi/node_modules/puppeteer');
const CHROME = process.env.PROBE_CHROME || '/usr/bin/google-chrome';

const URL = process.argv[2] || 'https://flixchill.link';
const TITLE = process.argv[3] || 'John Wick';
const SECS = parseInt(process.argv[4] || '120', 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    userDataDir: '/tmp/cvchain-' + process.pid,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
           '--disable-blink-features=AutomationControlled', '--mute-audio'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 120)));

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => {
    const c = [...document.querySelectorAll('.movie-card')].filter(e => !e.classList.contains('skeleton'));
    return c.length > 5;
  }, { timeout: 60000 });

  // Search, then click the card whose title actually matches.
  const s = await page.$('input[type="search"], #search, input[placeholder*="earch" i]');
  if (s) { await s.click({ clickCount: 3 }); await s.type(TITLE, { delay: 25 }); await sleep(3000); }

  const clicked = await page.evaluate((t) => {
    const cards = [...document.querySelectorAll('.movie-card')].filter(e => !e.classList.contains('skeleton'));
    const want = t.toLowerCase();
    let hit = cards.find(c => (c.textContent || '').toLowerCase().includes(want));
    if (!hit) return null;
    const titleEl = hit.querySelector('.movie-title, .title, h3, h4') || hit;
    const label = (titleEl.textContent || '').trim().slice(0, 50);
    hit.click();
    return label;
  }, TITLE);
  console.log('== target:', JSON.stringify(clicked || 'NOT FOUND'));
  if (!clicked) { await browser.close(); process.exit(2); }
  await sleep(3500);

  // Press the detail-view play control if present.
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button,a')];
    const b = btns.find(x => /^(\s*▶)?\s*(watch now|play)\s*$/i.test(x.textContent || ''));
    if (b) b.click();
  });

  const timeline = [];
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < SECS * 1000) {
    const st = await page.evaluate(() => {
      const t = (document.body.innerText || '').replace(/\s+/g, ' ');
      const m = t.match(/TRYING\s+.*?\.\.\./i);
      return { trying: m ? m[0] : null, spinner: !!document.querySelector('.spinner,[class*="spinner"]') };
    });
    // provider frames with real video
    let best = null;
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      try {
        const v = await f.evaluate(() => {
          const el = document.querySelector('video');
          if (!el) return null;
          return { rs: el.readyState, dur: Math.round(el.duration || 0), t: Math.round(el.currentTime || 0) };
        });
        if (v && v.dur > 60 && v.rs >= 2) {
          const txt = await f.evaluate(() => (document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 80) : '')).catch(() => '');
          best = { host: new URL(f.url()).host, ...v, txt, gate: /ad ?block|unlock|install/i.test(txt) };
        }
      } catch (e) {}
    }
    const key = `${st.trying}|${best ? best.host : '-'}|${best ? best.rs : '-'}`;
    if (key !== last) {
      timeline.push(`${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s  trying=${st.trying || '-'}  video=${best ? best.host + ' rs' + best.rs + ' dur' + best.dur + (best.gate ? ' GATED' : '') : 'none'}`);
      last = key;
    }
    if (best && best.dur > 60 && best.rs >= 2) break;
    await sleep(2000);
  }

  // Final: is the picture actually advancing?
  let advancing = null;
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    try {
      const a = await f.evaluate(() => { const v = document.querySelector('video'); return v ? { t: v.currentTime, rs: v.readyState, dur: v.duration } : null; });
      if (a && a.dur > 60) {
        await sleep(3000);
        const b = await f.evaluate(() => { const v = document.querySelector('video'); return v ? { t: v.currentTime } : null; });
        advancing = { host: new URL(f.url()).host, from: +a.t.toFixed(1), to: b ? +b.t.toFixed(1) : null, rs: a.rs, dur: Math.round(a.dur) };
        break;
      }
    } catch (e) {}
  }

  console.log('\n== TIMELINE');
  timeline.forEach(l => console.log('  ' + l));
  console.log('\n== ADVANCING:', JSON.stringify(advancing));
  console.log('== pageerrors:', errors.length, errors.slice(0, 4));
  await page.screenshot({ path: '/tmp/cv-chain.png' }).catch(() => {});
  await browser.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
