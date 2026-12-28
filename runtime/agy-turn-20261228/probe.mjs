import { HerdrPipe } from '../../../herdr-phone-panel/src/herdr-pipe.mjs';
import { pipePath } from '../../restart-recovery.mjs';
import { AgyReporter } from '../../agy-state.mjs';
import { AgyEvents } from '../../agy-events.mjs';
import path from 'node:path';
const socket=process.argv[2];
if(!socket.includes('turnlab-') && !socket.includes('agydot-')) throw Error('not a lab');
const pipe=new HerdrPipe({pipePath:pipePath(socket),extraMethods:['pane.report_agent','pane.release_agent','pane.report_metadata']});
const ev=new AgyEvents(path.dirname(import.meta.dirname),socket,console.log);
const reporter=new AgyReporter(undefined,ev);
let timer,running=false,prev;
const wake=()=>{timer??=setTimeout(()=>{timer=undefined;run()},350)};
ev.watch(reporter.reader.root,wake);
async function run(){
 if(running)return;
 running=true;
 try{
   const snapshot=(await pipe.call('session.snapshot')).snapshot;
   const a=snapshot.panes.find(a=>a.agent==='agy');
   const view=JSON.stringify([a?.agent_status,a?.tokens?.agy_title_session,a?.tokens?.agy_lifecycle,a?.tokens?.agy_db_state,a?.agent_session]);
   if(prev!==view)console.log(Date.now(),view);
   prev=view;
   await reporter.reconcile({call:async(m,p)=>{console.log(Date.now(),m,p);return pipe.call(m,p)}},snapshot);
   if(reporter.updated)wake();
 } catch(e){console.log(e)}
 finally{running=false}
}
setInterval(run,1200);run();
