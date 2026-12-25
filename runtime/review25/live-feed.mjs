import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionGraphAgents, herdrCall } from '../../../taskquay/dist/session-graph-agents.js';
import { HerdrChangeFeed } from '../../../taskquay/dist/session-graph-herdr-changes.js';
import { Store } from '../../../sg-core/store.mjs';
import { herdrReader } from '../../../sg-core/herdr-feed.mjs';
import { overlayView } from '../../../sg-core/step-sync.mjs';
const dir=path.join(import.meta.dirname,process.argv[2]);
const {session,socket,pane}=JSON.parse(fs.readFileSync(path.join(dir,'lab.json')));
if(!session.startsWith('park-matrix-')||!socket.includes(session))throw Error('wrong server');
process.env.HERDR_SOCKET_PATH=socket;
const tmp=fs.mkdtempSync(path.join(dir,'test-'));
const store=new Store(path.join(tmp,'db.sqlite'));
const agents=new SessionGraphAgents({stateDir:tmp});
const feed=new HerdrChangeFeed({list:()=>herdrCall('pane.list'),onChange:()=>agents.invalidateInventory()});
const reader=herdrReader({store,request:async (route,input)=>agents.session(input),onError:e=>console.log(e.message)});
let after,previous;
const start=Date.now();
try {
  while(Date.now()-start<180000){
    const change=await feed.changes(after,1);
    after=change.seq;
    if(change.changed){
      const list=await agents.list();
      list.sessions=list.sessions.filter(x=>x.terminalId===pane.terminal_id);
      await reader.inventory(list);
      await sleep(120);
      const view=overlayView(store);
      const current=JSON.stringify([list.sessions.map(r=>[r.state,r.background,r.focused]),view.pending.map(r=>r.messageId)]);
      if(previous!==current){
        previous=current;console.log(Date.now(),current);
        fs.writeFileSync(path.join(dir,'view.json'),JSON.stringify({...view,ts:Date.now()}));
      }
    }
    if(fs.existsSync(path.join(dir,'feed-stop')))break;
  }
}finally{feed.close();await reader.close();await agents.close();store.close()}
