const puppeteer=require('puppeteer');
(async()=>{
 const b=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const p=await b.newPage();
 for(const w of [1024,1280,1301,1366,1440,1600,1920]){
  await p.setViewport({width:w,height:900});
  await p.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
  await new Promise(r=>setTimeout(r,700));
  const m=await p.evaluate(()=>{
   const nl=document.querySelector('.nav-links');
   const kids=[...document.querySelector('.nav-in').children].filter(e=>getComputedStyle(e).display!=='none');
   const boxes=kids.map(e=>{const r=e.getBoundingClientRect();return {n:(e.className&&e.className.toString().split(' ')[0])||e.tagName,l:Math.round(r.left),r:Math.round(r.right),w:Math.round(r.width)}});
   const linksContentRight=Math.round(nl.getBoundingClientRect().left)+nl.scrollWidth;
   let overlap=false;
   for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++){
     const a=boxes[i],c=boxes[j];
     if(a.l<c.r&&c.l<a.r&&Math.abs(a.l-c.l)>0){} // horizontal overlap same row
   }
   // explicit: does link content run into the next sibling's left edge?
   const next=kids[kids.indexOf(nl)+1];
   const nextL=next?Math.round(next.getBoundingClientRect().left):null;
   return {linksBox:[Math.round(nl.getBoundingClientRect().left),Math.round(nl.getBoundingClientRect().right)],contentRight:linksContentRight,nextL,spill:nextL?Math.max(0,linksContentRight-nextL):0,wrap:getComputedStyle(document.querySelector('.nav-in')).flexWrap,navSW:document.documentElement.scrollWidth,vw:innerWidth};
  });
  console.log(w,JSON.stringify(m));
 }
 await b.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
