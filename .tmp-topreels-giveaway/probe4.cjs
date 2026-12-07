const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,1200));
 const o=await page.evaluate(()=>{
   const wb=document.querySelector('.walletbox');
   const chain=[];let el=wb;
   while(el&&el!==document.documentElement){const b=el.getBoundingClientRect(),c=getComputedStyle(el);
     chain.push({tag:el.tagName.toLowerCase(),id:el.id||'',cls:(el.className&&el.className.toString().slice(0,40))||'',
       w:Math.round(b.width),l:Math.round(b.left),r:Math.round(b.right),disp:c.display,gcols:c.gridTemplateColumns,minw:c.minWidth,ox:c.overflowX});
     el=el.parentElement;}
   let widest={w:0};
   wb.querySelectorAll('*').forEach(n=>{const b=n.getBoundingClientRect();if(b.width>widest.w)widest={tag:n.tagName.toLowerCase(),id:n.id||'',cls:(n.className&&n.className.toString().slice(0,40))||'',w:Math.round(b.width),sw:n.scrollWidth,minw:getComputedStyle(n).minWidth,ws:getComputedStyle(n).whiteSpace};});
   return {chain,widest};
 });
 console.log(JSON.stringify(o,null,1));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
