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
const TEXT='restart the cinevault service and tell me why the stream keeps buffering';
const typed=[];
for (const ch of TEXT) {
  setup.mockInput.pressKeys([ch]);
  await setup.flush(); await settle(40); await setup.flush();
  typed.push(ch);
  const f=setup.captureCharFrame().split('\n');
  const gi=f.findIndex(l=>l.includes('›'));
  const c=setup.captureSpans().cursor;
  const row=f[gi]||'';
  console.log(`len ${String(typed.length).padStart(2)} '${ch}' caret=${c[0]-1},${c[1]-1} row${gi}: ${JSON.stringify(row.slice(0,72))}`);
}
process.exit(0);
