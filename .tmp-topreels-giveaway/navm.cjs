const puppeteer=require('puppeteer');
(async()=>{
 const b=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const p=await b.newPage();
 for(const w of [1280,1366,1440,1600,1920]){
  await p.setViewport({width:w,height:900});
  await p.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
  await new Promise(r=>setTimeout(r,600));
  const m=await p.evaluate(()=>{
   const nav=document.querySelector('.nav-in');
   const cs=getComputedStyle(nav);
   const kids=[...nav.children].map(e=>{const r=e.getBoundingClientRect();return {n:(e.className&&e.className.toString().split(' ').slice(0,2).join('.'))||e.tagName,l:Math.round(r.left),w:Math.round(r.width),sw:e.scrollWidth}});
   const nl=document.querySelector('.nav-links');
   const st=getComputedStyle(nl);
   return {pad:cs.padding,gap:cs.gap,inner:Math.round(nav.getBoundingClientRect().width),kids,links:{w:Math.round(nl.getBoundingClientRect().width),sw:nl.scrollWidth,fs:st.fontSize,gap:st.gap}};
  });
  console.log(w,JSON.stringify(m));
 }
 await b.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
