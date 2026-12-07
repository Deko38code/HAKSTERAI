const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,1200));
 const o=await page.evaluate(()=>{
  const vw=innerWidth,list=[];
  document.querySelectorAll('*').forEach(el=>{
    const b=el.getBoundingClientRect();
    if(b.width>0 && b.right>vw+1){
      let chain=[],p=el.parentElement,clipped=false;
      while(p&&p!==document.documentElement){const c=getComputedStyle(p);chain.push(p.tagName.toLowerCase()+(p.id?'#'+p.id:'')+(p.className?'.'+p.className.toString().split(' ')[0]:'')+'['+c.overflowX+'/'+c.position+']');if(/hidden|auto|scroll/.test(c.overflowX)){clipped=true;break}p=p.parentElement;}
      list.push({tag:el.tagName.toLowerCase()+((el.id)?'#'+el.id:'')+(el.className?'.'+el.className.toString().split(' ').slice(0,2).join('.'):''),l:Math.round(b.left),r:Math.round(b.right),w:Math.round(b.width),clipped,chain:chain.slice(0,4)});
    }
  });
  list.sort((a,b)=>b.r-a.r);
  return {unclipped:list.filter(x=>!x.clipped).slice(0,14), maxRight:list.length?list[0].r:null, total:list.length};
 });
 console.log(JSON.stringify(o,null,1));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
