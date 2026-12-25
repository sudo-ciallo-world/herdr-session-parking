import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../store.mjs';
import { makeServer } from '../server.mjs';

async function setup(t, addOpts={}) {
  let at=10_000_000, seq=0;
  const store=new Store(':memory:',{clock:()=>at});
  const token='only-an-isolated-web-close-check';
  const server=makeServer({store,token,...addOpts});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));store.close();});
  const base='http://127.0.0.1:'+server.address().port;
  const key=()=>'web-close:00000000-0000-4000-8000-'+String(++seq).padStart(12,'0');
  const send=async(state, id='gpt-session', extra={}, rid=key()) => {
    const response=await fetch(base+'/interaction',{method:'POST',headers:{'X-Session-Graph-Token':token},
      body:JSON.stringify({type:'presence',id:rid,payload:{source:'web',conversationId:id,state,...extra}})});
    assert.equal(response.status,200);
    return response.json();
  };
  const proof=(closedAt=at-300_000,checkedAt=at)=>({webCloseEvidence:{version:1,kind:'tab-removed',closedAt,checkedAt}});
  const awardCount=()=>store.db.prepare('select count(*) n from rewards where deleted=0').get().n;
  return {store,key,send,proof,awardCount,at:()=>at,go:n=>{at+=n;},url:base};
}

test('no close reward on startup/sidebar ghosts, timer not elapsed, or stale proof; do not make a new card',async t=>{
  const x=await setup(t);
  await x.send('open');
  const node=x.store.row('sessions','gpt-session').data.nodeId;
  assert.equal((await x.send('closed')).ignored,'unverified_close');
  assert.equal((await x.send('closed','gpt-session',x.proof(x.at()-299_999))).ignored,'unverified_close');
  assert.equal((await x.send('closed','gpt-session',x.proof(x.at()-600_000,x.at()-21_000))).ignored,'unverified_close');
  assert.equal((await x.send('closed','ghost',x.proof())).ignored,'unobserved_session');
  assert.equal(x.store.row('sessions','ghost'),null);
  assert.equal(x.store.row('nodes',node).data.status,'unfinished');
  assert.equal(x.awardCount(),0);
  assert.equal((await fetch(x.url+'/health')).headers.get('X-SG-Web-Close'),'tab-removed-five-minute-v1');
});

test('ChatGPT/Claude: close once, leave unrelated card and ratings alone, receipt retry and reopen cannot re-award',async t=>{
  const x=await setup(t);
  for(const id of ['gpt-session','claude:chat-session']){
    await x.send('open',id,{observedAt:x.at()});
    const source=x.store.row('sessions',id);
    // Mature tracked cards can have a session-close award; unprocessed Inbox sessions do not.
    x.store.apply([{entity:'sessions',id,expectedVersion:source.version,data:{...source.data,inbox:false}}]);
    const node=x.store.row('sessions',id).data.nodeId;
    x.go(10);
    const closedAt=x.at(), event=x.key();
    x.go(300_000);
    assert.ok((await x.send('closed',id,x.proof(closedAt),event)).ok);
    const done=x.store.row('nodes',node);
    assert.equal(done.data.status,'completed');
    assert.equal(x.store.row('sessions',id).data.webCloseEvidence.eventId,event);
    assert.equal(done.data.ratingAcceptance,undefined);
    x.go(500);
    assert.equal((await x.send('closed',id,x.proof(closedAt),event)).ignored,'already_closed');
    await x.send('open',id,{observedAt:closedAt-2});
    assert.equal(x.store.row('nodes',node).data.status,'completed'); // stale event
    const ordinaryOpen=x.at();
    await x.send('open',id,{observedAt:ordinaryOpen});
    assert.equal(x.store.row('nodes',node).data.status,'unfinished'); // actual reopen
    assert.equal((await x.send('closed',id,x.proof(closedAt),event)).ignored,'already_closed');
    x.go(300_001);
    assert.ok((await x.send('closed',id,x.proof(ordinaryOpen+1))).ok);
    assert.equal(x.store.row('nodes',node).data.ratingAcceptance,undefined);
  }
  assert.equal(x.awardCount(),2);
});

test('presence observed after removal invalidates an in-flight close',async t=>{
  let released, start;
  const waitOnRequest=new Promise(resolve=>{start=resolve;});
  const pendingOutbox=new Promise(resolve=>{released=resolve;});
  const x=await setup(t,{consoleOutbox:{waits:async()=>{start();return pendingOutbox;}}});
  await x.send('open','gpt-session',{observedAt:x.at()});
  x.go(1);
  const closedAt=x.at();x.go(300_000);
  const response=x.send('closed','gpt-session',x.proof(closedAt));
  await waitOnRequest;
  await x.send('open','gpt-session',{observedAt:x.at()});
  released({requests:[]});
  assert.equal((await response).ignored,'seen_after_close');
  assert.equal(x.store.row('sessions','gpt-session').data.state,'open');
  assert.equal(x.awardCount(),0);
});

test('a later tab-close notice cannot repeat a manual acceptance or erase its rating receipt',async t=>{
  const x=await setup(t);
  await x.send('open','gpt-session',{observedAt:x.at()});
  const source=x.store.row('sessions','gpt-session');
  x.store.apply([{entity:'sessions',id:'gpt-session',expectedVersion:source.version,data:{...source.data,inbox:false}}]);
  const node=source.data.nodeId, before=x.store.row('nodes',node);
  const r=await fetch(x.url+'/interaction',{method:'POST',
    headers:{'X-Session-Graph-Token':'only-an-isolated-web-close-check'},
    body:JSON.stringify({type:'SG_COMPLETE_MANUALLY',id:'focusflow-idle:fixture',
      payload:{nodeId:node,expectedVersion:before.version,ratingIntent:'manual-task'}})});
  assert.equal((await r.json()).ok,true);
  const accepted=x.store.row('nodes',node);
  assert.equal(accepted.data.ratingAcceptance.source,'focusflow');
  x.go(300_001);
  assert.equal((await x.send('closed','gpt-session',x.proof())).ok,true);
  assert.equal(x.store.row('sessions','gpt-session').data.state,'closed');
  assert.deepEqual(x.store.row('nodes',node),accepted);
  assert.equal(x.awardCount(),1);
});
