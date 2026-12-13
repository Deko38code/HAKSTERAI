// Scrapes the public PortSwigger Web Security Academy lab catalogue.
// Writes: data/ps-labs.json (full) + data/academy-catalogue.js (compact, embedded in src/pages/labs.astro).
// Usage: node scripts/scrape-ps-labs.cjs
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const OUT_DIR = path.join(__dirname, '..', 'data');
(async () => {
  const browser = await puppeteer.launch({ headless: 'new', executablePath: '/usr/bin/chromium', args: ['--no-sandbox','--disable-dev-shm-usage','--disable-gpu'] });
  try {
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36');
    await page.goto('https://portswigger.net/web-security/all-labs', { waitUntil: 'networkidle2', timeout: 90000 });
    await page.waitForFunction(() => document.querySelectorAll('a[href*="/lab-"]').length > 10, { timeout: 60000 });
    const data = await page.evaluate(() => {
      const root = document.querySelector('#all-labs') || document.body;
      const res = []; let cur = null;
      const walk = (node) => {
        for (const el of node.children) {
          if (el.tagName === 'H2') { cur = { category: el.textContent.trim(), id: el.id, labs: [] }; res.push(cur); }
          else if (el.tagName === 'A' && /\/lab-/.test(el.getAttribute('href') || '')) {
            if (!cur) { cur = { category: 'Other', id: 'other', labs: [] }; res.push(cur); }
            const c = el.closest('div,li,p,span') || el;
            const t = (c.textContent || '').toUpperCase();
            const diff = t.includes('EXPERT') ? 'expert' : t.includes('PRACTITIONER') ? 'practitioner' : t.includes('APPRENTICE') ? 'apprentice' : '';
            cur.labs.push({ title: el.textContent.trim().replace(/\s+/g,' '), href: 'https://portswigger.net' + el.getAttribute('href'), difficulty: diff });
          } else walk(el);
        }
      };
      walk(root);
      return res;
    });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'ps-labs.json'), JSON.stringify(data, null, 2));
    const dm = { apprentice: 'a', practitioner: 'p', expert: 'e' };
    const compact = data.map(c => [c.category, c.id, c.labs.map(l => [l.title, l.href.replace('https://portswigger.net', ''), dm[l.difficulty] || ''])]);
    fs.writeFileSync(path.join(OUT_DIR, 'academy-catalogue.js'), 'var ACADEMY=' + JSON.stringify(compact) + ';\n');
    const byDiff = data.flatMap(c => c.labs).reduce((a, l) => (a[l.difficulty || 'none'] = (a[l.difficulty || 'none'] || 0) + 1, a), {});
    console.log('levels:', JSON.stringify(byDiff));
    const total = data.reduce((n,c)=>n+c.labs.length,0);
    console.log('categories:', data.length, 'labs:', total);
    for (const c of data) console.log(String(c.labs.length).padStart(3), c.category);
  } finally { await browser.close(); }
})();
