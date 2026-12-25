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
const reader=herdrReader({store,request:async (route,input)=>{
  if(route==='/herdr/changes')return feed.changes(input.after,input.waitSeconds);
  if(route==='/herdr/sessions'){
    const list=await agents.list();
    list.sessions=list.sessions.filter(x=>x.terminalId===pane.terminal_id);
    return list;
  }
  return agents.session(input);
},onError:e=>console.log(e.message)});
let after,previous;
const start=Date.now();
try {
  reader.start();
  while(Date.now()-start<240000){
    await sleep(220);
    if(store.now().seq!==after){
      after=store.now().seq;
      const view=overlayView(store);
      const current=JSON.stringify([view.sessions.map(r=>[r.state,r.background]),view.pending.map(r=>r.messageId)]);
      if(previous!==current){
        previous=current;fs.appendFileSync(path.join(dir,'feed.log'),Date.now()+' '+current+'\n');
        fs.writeFileSync(path.join(dir,'view.json'),JSON.stringify({...view,ts:Date.now()}));
      }
    }
    if(fs.existsSync(path.join(dir,'feed-stop')))break;
  }
}finally{feed.close();await reader.close();await agents.close();store.close()}
