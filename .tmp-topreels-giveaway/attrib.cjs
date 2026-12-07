const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,900));
 const r=await page.evaluate(()=>{
   const de=document.documentElement;
   const before=de.scrollWidth;
   const nav=document.querySelector('.nav-links');
   const navCS=nav?getComputedStyle(nav):null;
   const navW=nav?Math.round(nav.getBoundingClientRect().width):null;
   const link=Array.from(document.querySelectorAll('.nav-links a')).find(a=>a.getAttribute('href')==='#giveaway-hub');
   if(link) link.remove();
   const afterNavRemove=de.scrollWidth;
   const hub=document.getElementById('giveaway-hub');
   if(hub) hub.remove();
   const afterHubRemove=de.scrollWidth;
   return {before, afterNavRemove, afterHubRemove,
     navOverflowX:navCS?navCS.overflowX:null, navScrollW:nav?nav.scrollWidth:null, navW};
 });
 console.log(JSON.stringify(r));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
