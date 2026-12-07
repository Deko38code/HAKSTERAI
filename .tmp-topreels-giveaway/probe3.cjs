const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,1200));
 const o=await page.evaluate(()=>{
   const de=document.documentElement,b=document.body;
   const g=e=>{const c=getComputedStyle(e);return {id:e.id||'',tag:e.tagName.toLowerCase(),cls:(e.className&&e.className.toString().slice(0,40))||'',ox:c.overflowX,pos:c.position,w:Math.round(e.getBoundingClientRect().width),sw:e.scrollWidth}};
   const hits=[];
   document.querySelectorAll('*').forEach(el=>{
     const r=el.getBoundingClientRect();
     if(r.width>=395&&r.width<=430&&r.right>=370) hits.push({...g(el),l:Math.round(r.left),r:Math.round(r.right)});
   });
   return {html:g(de),body:g(b),hits:hits.slice(0,12)};
 });
 console.log(JSON.stringify(o,null,1));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
