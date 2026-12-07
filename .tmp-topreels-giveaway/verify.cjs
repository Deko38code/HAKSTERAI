const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 const perr=[];page.on('pageerror',e=>perr.push(String(e.message).slice(0,100)));
 const url='https://topreels-3230f40cc3.haksterai.com/';
 for(const [w,h] of [[360,640],[390,844],[414,896],[1440,900],[1920,1080]]){
  await page.setViewport({width:w,height:h});
  await page.goto(url,{waitUntil:'domcontentloaded',timeout:45000});
  await new Promise(r=>setTimeout(r,1200));
  const m=await page.evaluate(()=>{
    const de=document.documentElement;
    const card=document.querySelector('.gv-card').getBoundingClientRect();
    const pg=document.querySelector('.profgrid');
    const wb=document.querySelector('.walletbox');
    const wbr=wb?wb.getBoundingClientRect():null;
    let maxR=0; if(wb)wb.querySelectorAll('*').forEach(n=>{const b=n.getBoundingClientRect();if(b.right>maxR)maxR=b.right;});
    return {sw:de.scrollWidth,vw:innerWidth,
      card:[Math.round(card.left),Math.round(card.right)],
      cols:pg?getComputedStyle(pg).gridTemplateColumns:null,
      wb:wbr?[Math.round(wbr.left),Math.round(wbr.right)]:null,
      wbMaxChildR:Math.round(maxR),
      tiles:document.querySelectorAll('#gvCountdown .u').length,
      entry:!!document.getElementById('giveawayEntryButton'),
      region:!!document.getElementById('giveawayRegion'),
      navHub:Array.from(document.querySelectorAll('.nav-links a')).some(a=>a.getAttribute('href')==='#giveaway-hub'),
      x:((document.getElementById('gvShareX')||{}).href||'').includes('twitter.com/intent/tweet')};
  });
  await page.evaluate(()=>window.scrollTo(200,0));
  const sx=await page.evaluate(()=>window.scrollX);
  await page.evaluate(()=>window.scrollTo(0,0));
  const ok = m.sw<=m.vw && sx===0;
  console.log(JSON.stringify({vp:w+'x'+h,fit:ok,sw:m.sw,sx,card:m.card,cols:m.cols,wb:m.wb,childR:m.wbMaxChildR,tiles:m.tiles,entry:m.entry,region:m.region,navHub:m.navHub,shareX:m.x}));
 }
 console.log('pageerrors:'+JSON.stringify(perr));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
