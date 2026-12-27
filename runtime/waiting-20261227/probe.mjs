import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { HerdrPipe } from '../../../herdr-phone-panel/src/herdr-pipe.mjs';
import { pipePath } from '../../restart-recovery.mjs';
import { WaitingRoom, emptyScreen, correctLaunch } from '../../waiting-room.mjs';

const root = import.meta.dirname;
const installed = fs.realpathSync('F:/soft/Herdr/bin/herdr.exe');
const name = 'waiting-check-' + randomUUID().slice(0,8);
console.log('isolated session',name);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR_|CODEX_|XDG_|MSYSTEM|SHLVL|SHELL)/i.test(k)));
const pathKey = Object.keys(env).find(k=>k.toLowerCase()==='path');
env[pathKey]=env[pathKey].split(';').filter(p=>!p.includes('codex-path')).join(';');
const config = path.join(root,'probe.toml');
const original = fs.readFileSync(path.join(process.env.APPDATA,'herdr/config.toml'),'utf8');
const testConfig = original.replace(/^(agy = .*?)#fab387/m, '$1#68b0ff')
  .replace('[experimental]', '[experimental]\nallow_nested = true');
assert.ok(testConfig.includes('#68b0ff'));
fs.writeFileSync(config, testConfig);
Object.assign(env, { HERDR_CONFIG_PATH:config, XDG_STATE_HOME:path.join(root,name), XDG_CONFIG_HOME:path.join(root,'cfg') });
const exe = installed;
const call = (session,...args) => {
  assert.ok([name,name+'-outer'].includes(session));
  const raw = execFileSync(exe, ['--session', session,...args], {env, cwd:root, windowsHide:true,timeout:18000,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  return raw.startsWith('{') ? JSON.parse(raw).result : raw;
};
const servers = [];
async function server(session) {
  const status = call(session,'status','server');
  const socket = status.match(/socket: (.*)/)?.[1].trim();
  assert.ok(status.includes('not running') && socket.includes('\\'+session+'\\'));
  const proc = spawn(exe,['--session', session,'server'],{env,cwd:root,windowsHide:true,stdio:'ignore'});
  servers.push({session,proc});
  const pipe = new HerdrPipe({pipePath:pipePath(socket),timeoutMs:65000,extraMethods:['tab.create','pane.report_agent','pane.report_metadata','agent.start']});
  for(let i=0; i<70; i++) {
    await delay(350);
    if(proc.exitCode!==null) throw Error('server exited '+proc.exitCode);
    try { if((await pipe.call('session.snapshot')).snapshot) return pipe; } catch {}
  }
  throw Error('no test server');
}
const start = Date.now();
const log = (event,data)=>console.log(Math.round((Date.now()-start)/100)/10,event,JSON.stringify(data));
const kinds=['agy','codex','claude'];
async function exercise(pipe,ws) {
  const workspace = ws.workspace_id;
  const room = new WaitingRoom({log,notify(){}});
  const snapshot = async () => (await pipe.call('session.snapshot')).snapshot;
  const opts={workspace,excluded:new Set(),busy:new Set(),allowStart:true};
  const read = async pane_id => (await pipe.call('pane.read',{pane_id,source:'visible',format:'text',strip_ansi:true})).read.text;
  async function fill(stage) {
    const until = Date.now()+255000;
    let last = '';
    while(Date.now()<until) {
      const snap = await snapshot();
      assert.equal(snap.focused_pane_id,ws.pane_id);
      assert.ok(snap.panes.length <= 11);
      await room.reconcile(pipe,snap,opts);
      const status = {};
      for (const p of snap.panes.filter(p=>!p.agent && p.pane_id!==ws.pane_id)) {
        const text=(await read(p.pane_id)).trim();
        status[p.pane_id]=[text.length,
          text.split(/\r?\n/).filter(s=>/Error:|cannot|failed|not found|无法|错误|拒绝|^(?:\s+)?›|update/i.test(s)).slice(-2).map(s=>s.trim().slice(0,85))];
      }
      for (const p of snap.panes.filter(p=>kinds.includes(p.agent))) {
        const text = await read(p.pane_id);
        const a = snap.agents.find(a=>a.pane_id===p.pane_id);
        status[p.pane_id]=[p.agent,p.agent_status,emptyScreen(p.agent,text),a.display_agent||a.name||a.agent,
          text.includes('waiting-probe-draft'),text.includes('[?2027;'),!a.name||p.tokens?.waiting_alias!=null,a.name,p.cwd,p.tokens?.spawned_by];
      }
      if(JSON.stringify(status)!==last) { log(stage,status); last=JSON.stringify(status); }
      if(kinds.every(k=>room.slots[k]?.length===1 && !room.jobs[k] && !room.refills[k]?.length
          && status[room.slots[k][0].pane]?.[3]===k && status[room.slots[k][0].pane]?.[6])) {
        const slots={};
        for(const k of kinds) {
          const p=snap.panes.find(p=>p.pane_id===room.slots[k][0].pane);
          assert.ok(await correctLaunch(pipe,p));
          assert.ok(emptyScreen(k,await read(p.pane_id)));
          slots[k]=p.pane_id;
        }
        return slots;
      }
      await delay(850);
    }
    log('timeout',room);
    throw Error('blank slots timeout');
  }
  const before=await fill('initial');
  for(const [kind,id] of Object.entries(before)) {
    assert.ok(emptyScreen(kind,await read(id)));
    call(name,'pane','send-text',id,'waiting-probe-draft');
  }
  await delay(1400);
  const after=await fill('replacement');
  for(const [kind,id] of Object.entries(before)) {
    assert.notEqual(after[kind],id);
    assert.ok((await read(id)).includes('waiting-probe-draft'));
  }
  for(let i=0;i<4;i++){await delay(900);await room.reconcile(pipe,await snapshot(),opts);}
  assert.equal((await snapshot()).panes.filter(p=>kinds.includes(p.agent)).length,6);
  assert.deepEqual(room.jobs,{});
  const result={session:name, before,after,focusPreserved:true,draftsIntact:true,exactlySix:true};
  log('verified',result);
  fs.writeFileSync(path.join(root,'verified-refills.json'), JSON.stringify(result,null,2));
}
async function colors(pipe,ws) {
  const built=path.join(root,'candidate/herdr.exe');
  assert.ok(fs.existsSync(built));
  const other=call(name,'tab','create','--workspace',ws.workspace_id,'--cwd',root,'--label','two','--no-focus').root_pane;
  for(const p of [ws,other]) call(name,'pane','run',p.pane_id,'Start-Sleep -Seconds 180');
  await delay(3000);
  const refresh=async()=>{
    for (const [p,model] of [[ws,'neon'],[other,'hydrogen']]) {
      await pipe.call('pane.report_agent',{pane_id:p.pane_id,source:'custom:probe',agent:'agy',state:'idle',seq:Date.now()});
      await pipe.call('pane.report_metadata',{pane_id:p.pane_id,source:'custom:probe-model',agent:'agy',tokens:{short_model:model}});
    }
  };
  await refresh();
  const outer=await server(name+'-outer');
  const client=call(name+'-outer','workspace','create','--cwd',root,'--label','client','--focus').root_pane;
  await delay(1700);
  const cmd=`& 'C:/Python314/python.exe' 'F:/work/debug+dev/herdr-retention-color-20261029/test-client.py' '${built}' '${name}'`;
  call(name+'-outer','pane','run',client.pane_id,cmd);
  for(let i=0;i<30;i++){
    await delay(950);
    await refresh();
    const ans=(await outer.call('pane.read',{pane_id:client.pane_id,source:'visible',format:'ansi',strip_ansi:false})).read.text;
    fs.writeFileSync(path.join(root,'last-frame.ansi'),ans);
    const rows=[];
    for(const line of ans.split(/\r?\n/)){
      const colors=[]; let text='',color;
      for(const token of line.split(/(\x1b\[[\d;:]*m)/)){
        if(token.startsWith('\x1b[')){
          const rgb=token.match(/38[;:]2[;:]([\d]+)[;:]([\d]+)[;:]([\d]+)/);
          if(rgb) color=rgb.slice(1).map(n=>Number(n).toString(16).padStart(2,'0')).join('');
          else if(/^\x1b\[(?:0|39)?m$/.test(token)) color=undefined;
        }else{ text+=token; for(let j=0;j<token.length;j++) colors.push(color); }
      }
      for(const word of ['agy','neon','hydrogen']){
        const at=text.indexOf(word);
        if(at>=0) rows.push([word,colors.slice(at,at+word.length)]);
      }
    }
    if(rows.length>=4){
      log('captured',rows);
      assert.equal(rows.filter(([w,c])=>w==='agy' && c.join(',')==='68b0ff,bf95ff,f6859b').length,2);
      for(const [word,color] of [['neon','94e2d5'],['hydrogen','f5c2e7']])
        assert.ok(rows.some(([w,c])=>w===word && c.every(x=>x===color)));
      fs.writeFileSync(path.join(root,'verified-colors.json'),JSON.stringify({name,rows},null,2));
      return;
    }
  }
  throw Error('no full color frame');
}
try {
  const pipe=await server(name);
  const ws=call(name,'workspace','create','--cwd','F:/work/debug+dev','--label','debug+dev','--focus').root_pane;
  if(process.argv[2]==='colors') await colors(pipe,ws);
  else await exercise(pipe,ws);
} finally {
  for (const {session,proc} of servers.reverse()) {
    if(proc.exitCode===null){
      try {call(session,'server','stop');} catch{}
      for(let i=0;i<30&&proc.exitCode===null;i++) await delay(250);
      if(proc.exitCode===null) proc.kill();
    }
  }
}
