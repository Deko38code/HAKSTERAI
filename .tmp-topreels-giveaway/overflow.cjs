const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,900));
 const out=await page.evaluate(()=>{
   const vw=innerWidth, rows=[];
   document.querySelectorAll('*').forEach(el=>{
     const b=el.getBoundingClientRect();
     if(b.right>vw+1 && b.width>0){
       const cs=getComputedStyle(el);
       rows.push({tag:el.tagName.toLowerCase(),id:el.id||'',cls:(el.className&&el.className.toString().slice(0,60))||'',
         l:Math.round(b.left),r:Math.round(b.right),w:Math.round(b.width),pos:cs.position,ow:cs.overflowX});
     }
   });
   return {vw, bodySW:document.body.scrollWidth, rows:rows.slice(0,25)};
 });
 console.log(JSON.stringify(out,null,1));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
