const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 const url='https://topreels-3230f40cc3.haksterai.com/';
 const vps=[[360,640],[390,844],[414,896],[1440,900],[1920,1080]];
 for(const [w,h] of vps){
   await page.setViewport({width:w,height:h,deviceScaleFactor:1});
   await page.goto(url,{waitUntil:'domcontentloaded',timeout:45000});
   await new Promise(r=>setTimeout(r,1200));
   const r=await page.evaluate(()=>{
     const de=document.documentElement;
     const q=s=>document.querySelector(s);
     const box=s=>{const el=q(s);if(!el)return null;const b=el.getBoundingClientRect();return {l:Math.round(b.left),r:Math.round(b.right),w:Math.round(b.width),h:Math.round(b.height)}};
     return {vw:innerWidth, sw:de.scrollWidth,
       hub:box('#giveaway-hub'), card:box('.gv-card'), count:box('#gvCountdown'),
       share:box('.gv-share'), prizes:box('.gv-prizes'),
       state:q('#gvState')?q('#gvState').textContent.trim():null,
       cells:document.querySelectorAll('#gvCountdown .u').length,
       entryBtn:!!q('#giveawayEntryButton'), region:!!q('#giveawayRegion'),
       navLink:Array.from(document.querySelectorAll('.nav-links a')).some(a=>a.getAttribute('href')==='#giveaway-hub'),
       xHref:(q('#gvShareX')||{}).href||null};
   });
   console.log(JSON.stringify({vp:w+'x'+h,...r}));
 }
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
