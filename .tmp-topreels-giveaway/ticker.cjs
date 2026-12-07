const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,900));
 const out=await page.evaluate(()=>{
  const t=document.querySelector('.ts-tab');
  const chain=[];
  let el=t;
  while(el&&el!==document.documentElement){
    const b=el.getBoundingClientRect(); const cs=getComputedStyle(el);
    chain.push({tag:el.tagName.toLowerCase(),id:el.id||'',cls:(el.className&&el.className.toString().slice(0,70))||'',
      l:Math.round(b.left),r:Math.round(b.right),w:Math.round(b.width),ow:cs.overflowX,pos:cs.position,white:cs.whiteSpace});
    el=el.parentElement;
  }
  const anchors=[];
  document.querySelectorAll('a').forEach(a=>{const b=a.getBoundingClientRect(); if(b.right>361) anchors.push({txt:a.textContent.trim().slice(0,24),href:(a.getAttribute('href')||'').slice(0,40),l:Math.round(b.left),r:Math.round(b.right)});});
  return {chain, anchors:anchors.slice(0,12)};
 });
 console.log(JSON.stringify(out,null,1));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
