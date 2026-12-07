const puppeteer=require('puppeteer');
(async()=>{
 const b=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const p=await b.newPage();
 for(const w of [1024,1280,1440,1600,1920]){
  await p.setViewport({width:w,height:900});
  await p.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
  await new Promise(r=>setTimeout(r,700));
  const m=await p.evaluate(()=>{
   const g=s=>{const e=document.querySelector(s);if(!e)return null;const r=e.getBoundingClientRect();return {l:Math.round(r.left),r:Math.round(r.right),w:Math.round(r.width),sw:e.scrollWidth}};
   const nl=document.querySelector('.nav-links');
   return {navIn:g('.nav-in'),brand:g('.brand'),links:g('.nav-links'),cta:g('.nav-cta'),gap:getComputedStyle(nl).gap,ox:getComputedStyle(nl).overflowX,count:nl.children.length};
  });
  console.log(w,JSON.stringify(m));
 }
 await b.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
