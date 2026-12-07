const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,1200));
 const o=await page.evaluate(()=>{
  const de=document.documentElement, base=de.scrollWidth, out=[];
  Array.from(document.body.children).forEach((ch,i)=>{
    const d=ch.style.display; ch.style.display='none';
    const sw=de.scrollWidth; ch.style.display=d;
    if(sw<base) out.push({i,tag:ch.tagName.toLowerCase(),id:ch.id||'',cls:(ch.className&&ch.className.toString().slice(0,50))||'',after:sw});
  });
  return {base,out};
 });
 console.log(JSON.stringify(o,null,1));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
