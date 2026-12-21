import React from 'react';
const { createTestRenderer } = await import('@opentui/core/testing');
const { createRoot, flushSync } = await import('@opentui/react');
const { default: Transcript } = await import('../src/components/Transcript.jsx');
const e = React.createElement;
const W = 80, H = 20;
const setup = await createTestRenderer({ width: W, height: H });
const root = createRoot(setup.renderer);
const scrollRef = { current: null };
const settle = async (ms = 120) => { await setup.flush(); await new Promise(r=>setTimeout(r,ms)); await setup.flush(); };
const geom = () => { const n = scrollRef.current; const view = n?.viewport?.height||0; const max = Math.max(0,(n?.scrollHeight||0)-view); return { top: n?.scrollTop||0, max, view }; };
let messages = [];
const paint = () => flushSync(() => root.render(e('box',{style:{width:W,height:H,flexDirection:'column'}}, e(Transcript,{messages,width:W,height:H,live:true,grow:false,scrollRef,outputLabel:'▶ Output'}))));
paint(); await settle();
console.log('empty', JSON.stringify(geom()));
for (let i=0;i<10;i++){
  messages = [...messages, {id:`m${i}`, role: i%2?'user':'assistant', text:`turn ${i}: `+'line of text here that wraps around a bit '.repeat(3)}];
  paint(); await settle();
  const g = geom();
  console.log(`turn ${i}`, JSON.stringify(g), g.max>0 ? (g.top>=g.max-1 ? 'TAIL' : '*** NOT TAIL ***') : 'fits');
}
await settle(300);
console.log('final', JSON.stringify(geom()));
