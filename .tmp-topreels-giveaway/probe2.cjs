const puppeteer=require('puppeteer');
(async()=>{
 const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();
 const net=[];
 page.on('response',r=>{const u=r.url();if(u.includes('rmt.haksterai.com/api'))net.push({u:u.split('?')[0],s:r.status()});});
 page.on('requestfailed',q=>{const u=q.url();if(u.includes('rmt.haksterai.com/api'))net.push({u:u.split('?')[0],failed:q.failure()&&q.failure().errorText});});
 await page.setViewport({width:360,height:640});
 await page.goto('https://topreels-3230f40cc3.haksterai.com/',{waitUntil:'domcontentloaded',timeout:45000});
 await new Promise(r=>setTimeout(r,2000));
 const api=await page.evaluate(async()=>{
   try{const r=await fetch('https://rmt.haksterai.com/api/topreels/giveaway/status',{cache:'no-store'});
     const j=await r.json();
     return {ok:r.ok,status:r.status,acao:r.headers.get('access-control-allow-origin'),open:j&&j.giveaway&&j.giveaway.entriesOpen,closes:j&&j.giveaway&&j.giveaway.closesAt};
   }catch(e){return {err:String(e).slice(0,140)}}
 });
 const wide=await page.evaluate(()=>{
   const vw=innerWidth,res=[];
   const clip=el=>{const cs=getComputedStyle(el);return /hidden|auto|scroll/.test(cs.overflowX)||cs.position==='fixed'||cs.position==='sticky'};
   document.querySelectorAll('body *').forEach(el=>{
     const b=el.getBoundingClientRect();
     if(b.right<=vw+1||b.width===0)return;
     let p=el.parentElement,clipped=false;
     while(p&&p!==document.documentElement){if(clip(p)){clipped=true;break}p=p.parentElement;}
     if(!clipped){res.push({tag:el.tagName.toLowerCase(),id:el.id||'',cls:(el.className&&el.className.toString().slice(0,50))||'',l:Math.round(b.left),r:Math.round(b.right),w:Math.round(b.width)});}
   });
   return res.slice(0,10);
 });
 console.log('api '+JSON.stringify(api));
 console.log('net '+JSON.stringify(net.slice(-6)));
 console.log('unclipped '+JSON.stringify(wide));
 await browser.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
