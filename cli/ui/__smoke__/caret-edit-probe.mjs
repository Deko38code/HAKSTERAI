import React from 'react';
process.env.HOME='/tmp/probe-home'; process.env.HAKSTER_NO_INTRO='1'; process.env.HAKSTER_NO_HISTORY='1';
const { createTestRenderer } = await import('@opentui/core/testing');
const { createRoot, flushSync } = await import('@opentui/react');
const { default: App } = await import('/home/ghost/haksterAi/cli/ui/src/App.jsx');
const settle=(ms)=>new Promise(r=>setTimeout(r,ms));
globalThis.fetch=async()=>new Response(JSON.stringify({phase:'idle',connected:true,model:'p',trust:3,tokens:0}),{status:200,headers:{'Content-Type':'application/json'}});
const setup=await createTestRenderer({width:100,height:30});
const root=createRoot(setup.renderer);
flushSync(()=>root.render(React.createElement(App,{version:'probe'})));
await setup.flush(); await settle(400); await setup.flush();

const show=(label)=>{
  const f=setup.captureCharFrame().split('\n');
  const gi=f.findIndex(l=>l.includes('›'));
  const c=setup.captureSpans().cursor;
  console.log(`${label.padEnd(22)} caret=${c[0]-1},${c[1]-1}  ${JSON.stringify((f[gi]||'').slice(0,70))}`);
};
const step=async(fn,label,ms=45)=>{ fn(); await setup.flush(); await settle(ms); await setup.flush(); show(label); };

await step(()=>setup.mockInput.typeText('hello world'), 'typed: hello world');
await step(()=>{setup.mockInput.pressArrow('left');}, 'left');
await step(()=>{setup.mockInput.pressArrow('left');}, 'left');
await step(()=>{setup.mockInput.pressKey('X');}, 'type X mid-line');
await step(()=>{setup.mockInput.pressKey('Y');}, 'type Y mid-line');
await step(()=>{setup.mockInput.pressArrow('right');}, 'right');
await step(()=>{setup.mockInput.pressKey('Z');}, 'type Z');
await step(()=>{setup.mockInput.pressBackspace();}, 'backspace');
await step(()=>{setup.mockInput.typeText(' more words here');}, 'type more');
process.exit(0);
