// Dedicated headless profile, isolated SG store, no external network (fixtures via CDP).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Store } from '../store.mjs';
import { makeServer } from '../server.mjs';

const originOnly='http://127.0.0.1';
const liveExtension='C:/Users/user/Downloads/拓展/ChatGPT-Session-Graph';
const brave='C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe';
const token='only-dedicated-browser-fixture';

async function until(fn,label,ms=12_000) {
  const end=Date.now()+ms; let last;
  while(Date.now()<end) { try {const v=await fn();if(v)return v;} catch(e){last=e;} await wait(100); }
  throw Error(label + (last ? ': '+last.message : ''));
}
async function connect(endpoint) {
  const sock=new WebSocket(endpoint), pending=new Map();let seq=0, c, onEvent;
  await new Promise((ok,fail)=>{sock.onopen=ok;sock.onerror=fail;});
  sock.onmessage=e=>{
    const packet=JSON.parse(e.data);
    if(packet.id) {
      const pair=pending.get(packet.id); if(!pair)return;
      pending.delete(packet.id);clearTimeout(pair.timer);
      if(packet.error)pair.fail(Error(packet.error.message));else pair.ok(packet.result);
    }else onEvent?.(packet);
  };
  c={close:()=>sock.close(), on:fn=>onEvent=fn,
    send:(method,params={},sessionId)=>new Promise((ok,fail)=>{
      const id=++seq;
      const timer=setTimeout(()=>{pending.delete(id);fail(Error(method+' timeout'));},10_000);
      pending.set(id,{ok,fail,timer});sock.send(JSON.stringify({id,method,params,sessionId}));
    }),
    async eval(expression,sessionId){
      const p=await c.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},sessionId);
      if(p.exceptionDetails)throw Error(p.exceptionDetails.exception?.description??p.exceptionDetails.text);
      return p.result.value;
    },
  };
  return c;
}

test('headless Brave real close, accidental reopen, refresh, other window and exact delay', {timeout:80_000}, async()=>{
  const tmp=mkdtempSync(join(tmpdir(),'sg-close-brave-')), ext=join(tmp,'ext'), profile=join(tmp,'profile');
  const publicKey=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'der'});
  const eid=createHash('sha256').update(publicKey).digest('hex').slice(0,32).replace(/./g,x=>String.fromCharCode(97+parseInt(x,16)));
  let offset=0;
  const store=new Store(':memory:',{clock:()=>Date.now()+offset});
  store.db.prepare('INSERT INTO imports(digest,result) VALUES (?,?)').run('FIXTURE','{}');
  const server=makeServer({store,token,allowedOrigin:'chrome-extension://'+eid});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const endpoint=originOnly+':'+server.address().port;
  const inFlight=[];
  server.prependListener('request',(req,res)=>{if(req.url==='/interaction')res.once('finish',()=>inFlight.push(res.statusCode));});
  let proc, cd;
  try {
    for(const entry of readdirSync(liveExtension,{withFileTypes:true}))
      if(entry.name==='icons'||entry.isFile()&&!/^(test|reload-token)|\.before-/.test(entry.name)&&/\.(js|css|html|json)$/.test(entry.name))
        cpSync(join(liveExtension,entry.name),join(ext,entry.name),{recursive:entry.isDirectory()});
    const manifest=join(ext,'manifest.json'), m=JSON.parse(readFileSync(manifest,'utf8'));
    m.name='isolated SG close fixture';m.key=publicKey.toString('base64');delete m.commands;m.content_scripts=[];
    writeFileSync(manifest,JSON.stringify(m));
    const client=join(ext,'core-client.js');
    writeFileSync(client,readFileSync(client,'utf8').replace('http://127.0.0.1:8789',endpoint)
      .replace('let credential, failures','let credential = '+JSON.stringify(token)+', failures'));
    const bg=join(ext,'core-background.js');
    const real=readFileSync(bg,'utf8');
    const section=(a,b)=>{assert.ok(real.includes(a)&&real.includes(b));return real.slice(real.indexOf(a),real.indexOf(b));};
    // Load the production tab event listeners/closure code, without unrelated task broker, UI, or content capture.
    const harness=`import {tabConversationId,isDormantTab} from "./tab-presence.js";
import {webCloseGrace} from "./web-close-grace.js";
const connect=async()=>{};
const client={request:(path,{method,data})=>fetch(${JSON.stringify(endpoint)}+path,{method,
headers:{"X-Session-Graph-Token":${JSON.stringify(token)},"Content-Type":"application/json"},body:JSON.stringify(data)}).then(r=>r.json())};
const observe=(conversationId,url,title,state,observedAt)=>client.request('/interaction',{method:'POST',
data:{type:'presence',id:crypto.randomUUID(),payload:{source:'web',conversationId,url,title,state,observedAt}}});
const keepAwake={schedule:()=>{}};
`;
    writeFileSync(bg,harness+
      section("const TABS_SESSION_KEY","const put").replace('webCloseGrace({ chrome, prepare: connect,','webCloseGrace({ chrome, prepare: connect, now: () => Date.now(),')+
      section("function tabTitle","const captureSurface")+section("async function update","// A capture sent")+
      section("function logError","chrome.alarms.create(\"ctg-core-outbox\"")+
      '\nconst realProofNow=Date.now; Date.now=()=>realProofNow()+(globalThis.proofShift||0);\n'+
      'chrome.runtime.onMessage.addListener((m,_,reply)=>{if(m?.type!=="fixture:close")return false;'+
      'if(m.shift!==undefined)globalThis.proofShift=m.shift;'+
      'if(m.run){webClose.check().then(()=>reply(true),e=>reply(String(e)));return true;} reply(true); return false;});\n');
    proc=spawn(brave,['--headless=new','--disable-gpu','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1',
      '--enable-unsafe-extension-debugging','--user-data-dir='+profile,
      '--disable-extensions-except='+ext,'--load-extension='+ext,'--no-first-run','--no-default-browser-check',
      '--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1','about:blank'],
      {windowsHide:true,stdio:['ignore','ignore','pipe']});
    let launchError="";
    proc.stderr.on('data',data=>{launchError=(launchError+String(data)).slice(-1024);});
    const port=await until(()=>Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split(/\r?\n/)[0]),'dedicated debug port')
      .catch(error=>{throw Error(error.message+" "+launchError);});
    assert.ok(![9222,9322,8767,8768,8789].includes(port));
    const cdp=originOnly+':'+port;
    cd=await connect((await fetch(cdp+'/json/version').then(r=>r.json())).webSocketDebuggerUrl);
    const targets=()=>cd.send('Target.getTargets').then(x=>x.targetInfos);
    let worker=await until(async()=> (await targets()).find(x=>x.type==='service_worker'&&x.url==='chrome-extension://'+eid+'/core-background.js'),'worker not loaded',3000).catch(()=>null);
    if(!worker){
      assert.equal((await cd.send('Extensions.loadUnpacked',{path:ext})).id,eid);
      worker=await until(async()=> (await targets()).find(x=>x.type==='service_worker'&&x.url==='chrome-extension://'+eid+'/core-background.js'),'worker not loaded after unpack');
    }
    const attach=async id=>(await cd.send('Target.attachToTarget',{targetId:id,flatten:true})).sessionId;
    const control=await attach((await cd.send('Target.createTarget',{url:'chrome-extension://'+eid+'/capture.html',background:true})).targetId);
    await until(()=>cd.eval('Boolean(chrome.tabs&&chrome.storage.session)',control),'control');
    const workerMessage=data=>cd.eval('chrome.runtime.sendMessage('+JSON.stringify({type:'fixture:close',...data})+')',control);
    await until(()=>workerMessage({shift:0}),'setup worker');
    assert.equal(await cd.eval('fetch('+JSON.stringify(endpoint+'/health')+').then(r=>r.status,e=>String(e))',control),200);
    const jump=async v=>{offset=v;assert.equal(await workerMessage({shift:v}),true);};
    const run=async()=>assert.equal(await workerMessage({run:true}),true);
    const pending=()=>cd.eval('chrome.storage.session.get("ctg:web-close-grace:v1").then(x=>x["ctg:web-close-grace:v1"]||[])',control);
    const state=id=>store.row('sessions',id)?.data?.state;
    const source=(site,id)=>'https://'+(site==='claude'?'claude.ai/chat/':'chatgpt.com/c/')+id;
    const create=async (url, newWindow=false)=>{
      const {targetId}=await cd.send('Target.createTarget',{url:'about:blank',...(newWindow?{newWindow:true}:{background:true})});
      const sid=await attach(targetId);
      await cd.send('Fetch.enable',{patterns:[{urlPattern:'*'}]},sid);
      cd.on(packet=>{
        if(packet.sessionId!==sid||packet.method!=='Fetch.requestPaused')return;
        const {requestId,request}=packet.params;
        const good=request.url===url;
        cd.send(good?'Fetch.fulfillRequest':'Fetch.failRequest',good?{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'text/html'}],body:Buffer.from('<title>Fixture</title>').toString('base64')}:{requestId,errorReason:'BlockedByClient'},sid).catch(()=>{});
      });
      await cd.send('Page.navigate',{url},sid);
      return {id:targetId,sid};
    };
    const close=tab=>cd.send('Target.closeTarget',{targetId:tab.id});
    const summary=id=>store.row('sessions',id)?.data?.webCloseEvidence;
    const gpt='887134e8-76b4-43c1-8c7c-29a801c8218a';
    const cl='887134e8-76b4-43c1-8c7c-29a801c8218b';
    let a=await create(source('gpt',gpt));
    await until(()=>state(gpt)==='open','gpt open').catch(async error=>{
      console.error("fixture tabs",await cd.eval('chrome.tabs.query({}).then(ts=>ts.map(x=>[x.url,x.pendingUrl,x.status]))',control));
      console.error("fixture transport",inFlight);
      throw error;
    });
    await cd.send('Page.reload',{},a.sid);await wait(400);
    assert.deepEqual(await pending(),[],'refresh is not closure');
    await close(a);
    await until(async()=>(await pending()).some(x=>x.conversationId===gpt),'real native tab close recorded');
    await jump(294_000);await run();assert.equal(state(gpt),'open');
    a=await create(source('gpt',gpt));
    await until(async()=>!(await pending()).some(x=>x.conversationId===gpt),'undo close cancels timer');
    await jump(305_000);await run();assert.equal(state(gpt),'open');assert.equal(summary(gpt),undefined);
    let b=await create(source('gpt',gpt),true);
    await close(a);await wait(400);
    assert.ok(!(await pending()).some(x=>x.conversationId===gpt),'an open copy in another window blocks acceptance');
    await close(b);
    await until(async()=>(await pending()).some(x=>x.conversationId===gpt),'last copy close recorded');
    const cla=await create(source('claude',cl));
    await until(()=>state('claude:'+cl)==='open','Claude open');
    await close(cla);
    await until(async()=>(await pending()).some(x=>x.conversationId==='claude:'+cl),'Claude native close');
    await jump(611_000);await run();
    await until(()=>state(gpt)==='closed'&&state('claude:'+cl)==='closed','both sites accepted');
    assert.equal(summary(gpt).kind,'tab-removed');assert.ok(summary(gpt).checkedAt-summary(gpt).closedAt>=300_000);
    assert.equal(store.row('nodes','session:'+gpt).data.status,'completed');
    assert.equal(store.row('nodes','session:'+gpt).data.ratingAcceptance,undefined);
    assert.deepEqual(await pending(),[]);
    console.log('verified with real isolated browser tabs and SG: refresh, 4m54, undo, cross-window duplicate, ChatGPT/Claude, no rating');
  } finally{
    try{await cd?.send('Browser.close');}catch{}
    cd?.close();proc?.kill();if(proc&&proc.exitCode===null)await Promise.race([once(proc,'exit'),wait(1500)]);
    server.closeAllConnections();await new Promise(r=>server.close(r));store.close();
    try{rmSync(tmp,{recursive:true,force:true,maxRetries:3,retryDelay:150});}catch{}
  }
});
