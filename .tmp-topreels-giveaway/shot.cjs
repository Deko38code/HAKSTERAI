const puppeteer=require('puppeteer');
(async()=>{
 const b=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const p=await b.newPage();
 for(const [w,h,name] of [[360,900,'m360'],[1440,900,'d1440']]){
  await p.setViewport({width:w,height:h});
  await p.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
  await new Promise(r=>setTimeout(r,1200));
  await p.evaluate(()=>{const e=document.getElementById('giveaway-hub');e&&e.scrollIntoView({block:'start'});});
  await new Promise(r=>setTimeout(r,400));
  await p.screenshot({path:'/home/ghost/haksterAi/.tmp-topreels-giveaway/'+name+'.png'});
  await p.evaluate(()=>window.scrollTo(0,0));
  await new Promise(r=>setTimeout(r,200));
  await p.screenshot({path:'/home/ghost/haksterAi/.tmp-topreels-giveaway/'+name+'-top.png'});
 }
 await b.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
