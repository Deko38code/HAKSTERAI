#!/usr/bin/env node
/**
 * CineVault network + iframe trace. Records every /api/ request with timing,
 * every iframe src assignment, and the provider <video> state over time.
 *
 * Usage: node cv-net-trace.cjs [url] [imdbId] [seconds]
 */
const puppeteer = require('/home/ghost/haksterAi/node_modules/puppeteer');
const URL = process.argv[2] || 'https://flixchill.link';
const IMDB = process.argv[3] || 'tt1160419';
const SECS = parseInt(process.argv[4] || '120', 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome', headless: 'new',
    userDataDir: '/tmp/cvnet-' + process.pid,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
           '--disable-blink-features=AutomationControlled', '--mute-audio'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

  const T0 = Date.now();
  const reqs = [];
  page.on('request', r => {
    const u = r.url();
    if (/\/api\//.test(u) || /\.m3u8|\.mpd/.test(u)) reqs.push({ t: Date.now() - T0, url: u.slice(0, 110), done: null, status: null });
  });
  page.on('response', r => {
    const u = r.url();
    for (let i = reqs.length - 1; i >= 0; i--) {
      if (reqs[i].url === u.slice(0, 110) && reqs[i].done === null) { reqs[i].done = Date.now() - T0; reqs[i].status = r.status(); break; }
    }
  });
  page.on('console', m => { if (/timeout|next|no-picture|source/i.test(m.text())) console.log(`  [${((Date.now() - T0) / 1000).toFixed(0)}s console] ${m.text().slice(0, 150)}`); });

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.movie-card')].filter(e => !e.classList.contains('skeleton')).length > 5, { timeout: 60000 });
  console.log(`== page ready at ${((Date.now() - T0) / 1000).toFixed(0)}s`);

  // Instrument iframe src assignment so we see provider order including srcdoc frames.
  await page.evaluate(() => {
    window.__cvFrames = [];
    const obs = new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.tagName === 'IFRAME') window.__cvFrames.push({ t: Math.round(performance.now()), src: n.src || n.srcdoc?.slice(0, 60) || '' });
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
  });

  const clickAt = Date.now() - T0;
  const target = await page.evaluate((id) => {
    const btn = document.querySelector(`.btn-play[data-id="${id}"]`);
    if (!btn) return null;
    document.querySelector(`.movie-card[data-id="${id}"]`)?.scrollIntoView({ block: 'center' });
    btn.click();
    return { id, title: document.querySelector(`.movie-card[data-id="${id}"]`)?.dataset.title };
  }, IMDB);
  console.log('== click at', clickAt, 'ms ->', JSON.stringify(target));
  if (!target) { await browser.close(); process.exit(2); }

  // Sample state for SECS.
  const samples = [];
  let lastKey = '';
  while (Date.now() - T0 < clickAt + SECS * 1000) {
    const s = await page.evaluate(() => {
      const t = (document.body.innerText || '').replace(/\s+/g, ' ');
      const m = t.match(/TRYING\s+[^.]{1,30}\.\.\./i);
      return { trying: m ? m[0].trim() : null, spinner: !!document.querySelector('.spinner,[class*="spinner"]') };
    });
    let vid = null;
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      try {
        const v = await f.evaluate(() => { const e = document.querySelector('video'); return e ? { rs: e.readyState, dur: Math.round(e.duration || 0), t: +(+e.currentTime || 0).toFixed(1) } : null; });
        if (v && v.dur > 60) { let h = ''; try { h = new URL(f.url()).host; } catch (e) { h = '(srcdoc)'; } vid = { h, ...v }; }
      } catch (e) {}
    }
    const k = `${s.trying}|${vid ? vid.h + vid.rs + vid.t : '-'}`;
    if (k !== lastKey) {
      samples.push(`${((Date.now() - T0) / 1000).toFixed(0).padStart(4)}s trying=${s.trying || '-'} spinner=${s.spinner} video=${vid ? `${vid.h} rs${vid.rs} dur${vid.dur} t${vid.t}` : 'none'}`);
      lastKey = k;
    }
    await sleep(1200);
  }

  console.log('\n== SAMPLES');
  samples.forEach(s => console.log('  ' + s));

  console.log('\n== API CALLS');
  reqs.filter(r => /\/api\//.test(r.url)).forEach(r => console.log(`  ${String(r.t).padStart(5)}ms -> ${String(r.done ?? 'pending').padStart(6)}ms [${r.status ?? '...'}] ${r.url.replace(/^https?:\/\/[^/]+/, '')}`));

  const frames = await page.evaluate(() => window.__cvFrames || []).catch(() => []);
  console.log('\n== IFRAMES ATTACHED (' + frames.length + ')');
  frames.forEach(f => console.log(`  +${f.t}ms ${f.src}`));

  await browser.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
