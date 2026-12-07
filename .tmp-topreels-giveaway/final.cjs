const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 const errs=[];
 page.on('console',m=>{if(m.type()==='error')errs.push('console: '+m.text().slice(0,120));});
 page.on('pageerror',e=>errs.push('pageerror: '+String(e.message).slice(0,120)));
 const url='https://topreels-3230f40cc3.haksterai.com/';
 for(const [w,h] of [[360,640],[390,844],[414,896],[1440,900],[1920,1080]]){
   await page.setViewport({width:w,height:h});
   await page.goto(url,{waitUntil:'domcontentloaded',timeout:45000});
   await new Promise(r=>setTimeout(r,1300));
   const a=await page.evaluate(()=>{
     const b=document.querySelector('.gv-card').getBoundingClientRect();
     const sec=document.getElementById('gvCountdown');
     const secTxt=sec?sec.querySelectorAll('.u b')[3]:null;
     return {l:Math.round(b.left),r:Math.round(b.right),w:Math.round(b.width),
       vw:innerWidth,sw:document.documentElement.scrollWidth,
       tiles:document.querySelectorAll('#gvCountdown .u').length,
       secs:secTxt?secTxt.textContent:null,
       state:(document.getElementById('gvState')||{}).textContent||null};
   });
   await page.evaluate(()=>window.scrollTo(200,0));
   const scrollX=await page.evaluate(()=>window.scrollX);
   await new Promise(r=>setTimeout(r,1100));
   const secs2=await page.evaluate(()=>{const n=document.querySelectorAll('#gvCountdown .u b');return n[3]?n[3].textContent:null});
   const gutterOk = a.vw>=480 ? true : (a.l>=20 && a.r<=a.vw-20);
   console.log(JSON.stringify({vp:w+'x'+h,card:a.l+'-'+a.r,width:a.w,gutterOk,tiles:a.tiles,secs:a.secs+'->'+secs2,scrollX,sw:a.sw,state:a.state}));
 }
 console.log('errors:'+JSON.stringify(errs));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
