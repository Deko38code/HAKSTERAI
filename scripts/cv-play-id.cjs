#!/usr/bin/env node
/**
 * CineVault playback probe by IMDB id.
 * Clicks .btn-play[data-id="<imdb>"], then records the provider chain and
 * whether a <video> inside a provider frame actually decodes + advances.
 *
 * Usage: node cv-play-id.cjs [url] [imdbId] [seconds]
 */
const puppeteer = require('/home/ghost/haksterAi/node_modules/puppeteer');
const URL = process.argv[2] || 'https://flixchill.link';
const IMDB = process.argv[3] || 'tt1160419';
const SECS = parseInt(process.argv[4] || '120', 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    userDataDir: '/tmp/cvid-' + process.pid,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
           '--disable-blink-features=AutomationControlled', '--mute-audio'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 120)));
  const warns = [];
  page.on('console', m => { if (m.type() === 'warning' || m.type() === 'error') warns.push(m.text().slice(0, 140)); });

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.movie-card')].filter(e => !e.classList.contains('skeleton')).length > 5, { timeout: 60000 });

  const target = await page.evaluate((id) => {
    const btn = document.querySelector(`.btn-play[data-id="${id}"]`);
    const card = document.querySelector(`.movie-card[data-id="${id}"]`);
    if (!btn) return null;
    if (card) card.scrollIntoView({ block: 'center' });
    btn.click();
    return { id, title: card ? card.dataset.title : '?' };
  }, IMDB);
  console.log('== target:', JSON.stringify(target));
  if (!target) { console.log('!! id not on first page; aborting'); await browser.close(); process.exit(2); }

  const timeline = [];
  const t0 = Date.now();
  let last = null, best = null;
  while (Date.now() - t0 < SECS * 1000) {
    const st = await page.evaluate(() => {
      const t = (document.body.innerText || '').replace(/\s+/g, ' ');
      const m = t.match(/TRYING\s+\S*\s*[A-Z0-9.\- ]{1,24}\.\.\./i);
      return m ? m[0].trim() : null;
    });
    best = null;
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      try {
        const v = await f.evaluate(() => {
          const el = document.querySelector('video');
          if (!el) return null;
          return { rs: el.readyState, dur: Math.round(el.duration || 0), t: +(+el.currentTime || 0).toFixed(1) };
        });
        if (v && v.dur > 60) {
          let txt = '';
          try { txt = await f.evaluate(() => document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 90) : ''); } catch (e) {}
          let host = ''; try { host = new URL(f.url()).host; } catch (e) {}
          best = { host, ...v, gate: /ad ?block|unlock|install/i.test(txt), txt };
        }
      } catch (e) {}
    }
    const key = `${st}|${best ? best.host + best.rs : '-'}`;
    if (key !== last) {
      timeline.push(`${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s trying=${st || '-'}  video=${best ? `${best.host} rs${best.rs} dur${best.dur}s t${best.t}` + (best.gate ? ' GATED' : '') : 'none'}`);
      last = key;
    }
    await sleep(1500);
  }

  // Advance check on the currently attached provider.
  let advancing = null;
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    try {
      const a = await f.evaluate(() => { const v = document.querySelector('video'); return v && v.duration > 60 ? { t: v.currentTime, rs: v.readyState, dur: v.duration } : null; });
      if (a) {
        await sleep(4000);
        const b = await f.evaluate(() => { const v = document.querySelector('video'); return v ? { t: v.currentTime } : null; });
        let host = ''; try { host = new URL(f.url()).host; } catch (e) {}
        advancing = { host, from: +a.t.toFixed(1), to: b ? +b.t.toFixed(1) : null, rs: a.rs, dur: Math.round(a.dur) };
        break;
      }
    } catch (e) {}
  }

  console.log('\n== TIMELINE');
  timeline.forEach(l => console.log('  ' + l));
  console.log('\n== ADVANCING:', JSON.stringify(advancing));
  console.log('== pageerrors:', errors.length, errors.slice(0, 3));
  const srcWarns = warns.filter(w => /Source .* timed out|trying next|no-picture/i.test(w));
  console.log('== client warnings:', srcWarns.length, srcWarns.slice(0, 8));
  await page.screenshot({ path: `/tmp/cv-${IMDB}.png` }).catch(() => {});
  await browser.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
