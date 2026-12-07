const puppeteer=require('puppeteer');
(async()=>{
 const b=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const p=await b.newPage();
 const perrs=[]; p.on('pageerror',e=>perrs.push(e.message));
 for(const w of [1024,1280,1440,1920]){
  await p.setViewport({width:w,height:900});
  await p.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'networkidle2',timeout:60000});
  await new Promise(r=>setTimeout(r,900));
  const m=await p.evaluate(()=>{
   const R=e=>{const r=e.getBoundingClientRect();return {l:Math.round(r.left),r:Math.round(r.right),t:Math.round(r.top),b:Math.round(r.bottom)}};
   const nav=[...document.querySelector('.nav-in').children].filter(e=>getComputedStyle(e).display!=='none').map(e=>({n:(e.className||e.tagName).toString().split(' ')[0],...R(e),sw:e.scrollWidth,w:Math.round(e.getBoundingClientRect().width)}));
   // sibling overlap sharing vertical band
   let ov=[];
   for(let i=0;i<nav.length;i++)for(let j=i+1;j<nav.length;j++){
     const a=nav[i],c=nav[j];
     const vOverlap=Math.min(a.b,c.b)-Math.max(a.t,c.t)>4;
     const contentR=a.l+a.sw;
     if(vOverlap&&contentR>c.l+1&&c.l>a.l)ov.push(a.n+'('+a.sw+')>'+c.n+'@'+c.l);
     if(vOverlap&&a.r>c.l+1&&c.l>a.l)ov.push('box:'+a.n+'/'+c.n);
   }
   const pg=document.querySelector('.profgrid'), hg=document.querySelector('.hero-grid');
   return {navOv:ov,pgCols:pg?getComputedStyle(pg).gridTemplateColumns:null,hgCols:hg?getComputedStyle(hg).gridTemplateColumns:null,
    entry:!!document.getElementById('giveawayEntryButton'),region:!!document.getElementById('giveawayRegion'),
    shareX:(document.getElementById('gvShareX')||{}).href||'',navHub:!!document.querySelector('.nav-links a[href="#giveaway-hub"]'),
    hub:R(document.getElementById('giveaway-hub')),sw:document.documentElement.scrollWidth,vw:innerWidth};
  });
  console.log(w,JSON.stringify(m));
 }
 console.log('pageerrors',JSON.stringify(perrs.slice(0,3)));
 // status endpoint truth from the browser origin
 const s=await p.evaluate(async()=>{try{const r=await fetch('https://rmt.haksterai.com/api/topreels/giveaway/status',{cache:'no-store'});const j=await r.json();return {code:r.status,open:j.giveaway&&j.giveaway.entriesOpen,closes:j.giveaway&&j.giveaway.closesAt};}catch(e){return {err:e.message}}});
 console.log('status',JSON.stringify(s));
 await p.setViewport({width:1440,height:900});
 await p.screenshot({path:'fin-1440.png'});
 await p.setViewport({width:1280,height:800});
 await p.screenshot({path:'fin-1280.png'});
 await b.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
