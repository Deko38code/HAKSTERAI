const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,1200));
 const o=await page.evaluate(()=>{
  const vw=innerWidth,hd=document.getElementById('top'),list=[];
  hd.querySelectorAll('*').forEach(el=>{
    const b=el.getBoundingClientRect();
    if(b.width>0&&b.right>vw+1){
      let p=el.parentElement,clipped=false,cl=null;
      while(p&&p!==hd.parentElement){const c=getComputedStyle(p);if(/hidden|auto|scroll/.test(c.overflowX)){clipped=true;cl=p.tagName.toLowerCase()+(p.className?'.'+p.className.toString().split(' ')[0]:'')+'['+c.overflowX+']';break}p=p.parentElement;}
      list.push({tag:el.tagName.toLowerCase()+(el.id?'#'+el.id:'.'+(el.className&&el.className.toString().split(' ').slice(0,2).join('.'))||''),l:Math.round(b.left),r:Math.round(b.right),w:Math.round(b.width),clipped,cl});
    }
  });
  list.sort((a,b)=>b.r-a.r);
  return list.filter(x=>!x.clipped).slice(0,12);
 });
 console.log(JSON.stringify(o,null,1));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
