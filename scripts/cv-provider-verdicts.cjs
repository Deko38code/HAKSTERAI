#!/usr/bin/env node
/**
 * Per-provider verdict probe. Lets CineVault's own chain run, polls every 500ms,
 * and records the best <video> state each provider frame reached before the app
 * hopped away. Also records every postMessage the page receives (the app's only
 * "is it really playing" signal from a cross-origin provider).
 *
 * Usage: node cv-provider-verdicts.cjs [url] [imdbId] [seconds]
 */
const puppeteer = require('/home/ghost/haksterAi/node_modules/puppeteer');
const URL = process.argv[2] || 'https://flixchill.link';
const IMDB = process.argv[3] || 'tt1160419';
const SECS = parseInt(process.argv[4] || '200', 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hostOf = u => { try { return new URL(u).host; } catch (e) { return u ? '(srcdoc)' : '(blank)'; } };

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome', headless: 'new',
    userDataDir: '/tmp/cvverd-' + process.pid,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
           '--disable-blink-features=AutomationControlled', '--mute-audio'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

  const T0 = Date.now();
  const msgs = [];
  await page.exposeFunction('__cvMsg', (d, origin) => { if (msgs.length < 200) msgs.push({ t: Date.now() - T0, origin: hostOf(origin), d: String(d).slice(0, 90) }); });

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.movie-card')].filter(e => !e.classList.contains('skeleton')).length > 5, { timeout: 60000 });
  await page.evaluate(() => window.addEventListener('message', e => window.__cvMsg(
    typeof e.data === 'string' ? e.data : JSON.stringify(e.data || null), e.origin)));

  const target = await page.evaluate((id) => {
    const btn = document.querySelector(`.btn-play[data-id="${id}"]`);
    if (!btn) return null;
    document.querySelector(`.movie-card[data-id="${id}"]`)?.scrollIntoView({ block: 'center' });
    btn.click();
    return { id, title: document.querySelector(`.movie-card[data-id="${id}"]`)?.dataset.title };
  }, IMDB);
  console.log('== target', JSON.stringify(target));
  if (!target) { await browser.close(); process.exit(2); }

  const per = new Map(); // host -> {first, last, maxRs, dur, maxT, played}
  const order = [];
  const clickAt = Date.now() - T0;
  while (Date.now() - T0 < clickAt + SECS * 1000) {
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      const h = hostOf(f.url());
      if (!per.has(h)) { per.set(h, { first: Date.now() - T0, last: 0, maxRs: 0, dur: 0, maxT: 0 }); order.push(h); }
      const rec = per.get(h);
      rec.last = Date.now() - T0;
      try {
        const v = await f.evaluate(() => { const e = document.querySelector('video'); return e ? { rs: e.readyState, dur: Math.round(e.duration || 0), t: +(+e.currentTime || 0).toFixed(1) } : null; });
        if (v) { rec.maxRs = Math.max(rec.maxRs, v.rs); if (v.dur > rec.dur) rec.dur = v.dur; rec.maxT = Math.max(rec.maxT, v.t); }
      } catch (e) {}
    }
    await sleep(500);
  }

  console.log('\n== PROVIDER VERDICTS (in chain order)');
  for (const h of order) {
    const r = per.get(h);
    const verdict = r.maxRs >= 3 && r.dur > 60 ? (r.maxT > 0.5 ? 'PLAYS' : 'loaded, not advancing') : (r.maxRs ? 'metadata only' : 'no video element');
    console.log(`  ${h.padEnd(34)} ${String(r.first).padStart(6)}→${String(r.last).padStart(6)}ms  rs${r.maxRs} dur${String(r.dur).padStart(5)} t${String(r.maxT).padStart(5)}  ${verdict}`);
  }

  console.log('\n== POSTMESSAGES RECEIVED (' + msgs.length + ')');
  msgs.slice(0, 20).forEach(m => console.log(`  +${m.t}ms from ${m.origin}: ${m.d}`));

  const playing = order.filter(h => { const r = per.get(h); return r.maxRs >= 3 && r.dur > 60; });
  console.log('\n== RESULT: providers that reached decodable video:', playing.length ? playing.join(', ') : 'NONE');
  await browser.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
