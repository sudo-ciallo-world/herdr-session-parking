import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { HerdrPipe } from '../../../herdr-phone-panel/src/herdr-pipe.mjs';
import { pipePath } from '../../restart-recovery.mjs';
import { WaitingRoom, emptyScreen, correctLaunch } from '../../waiting-room.mjs';
const dir = import.meta.dirname;
const name = 'blank-check-' + randomUUID().slice(0,8);
const trace = process.argv[2] === 'trace';
const dev = 'F:/work/debug+dev';
const exe = 'F:/soft/Herdr/bin/herdr.exe';
const home = path.join(dir,name);
fs.mkdirSync(home);
const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(HERDR_|CODEX_|XDG_|MSYSTEM|SHLVL|SHELL|NO_COLOR)/i.test(k)));
const k = Object.keys(env).find(k=>k.toLowerCase()==='path');
env[k]=env[k].split(';').filter(p=>!p.includes('codex-path')).join(';');
Object.assign(env,{HERDR_CONFIG_PATH:path.join(process.env.APPDATA,'herdr/config.toml'),XDG_STATE_HOME:home,XDG_CONFIG_HOME:path.join(home,'cfg')});
if(trace) {
  const config=fs.readFileSync(env.HERDR_CONFIG_PATH,'utf8').replace('[experimental]', '[experimental]\nallow_nested = true');
  env.HERDR_CONFIG_PATH=path.join(home,'probe.toml');
  fs.writeFileSync(env.HERDR_CONFIG_PATH,config);
}
const opt = { env, windowsHide:true, cwd:dir,stdio:['ignore','pipe','pipe'], timeout:20000, encoding:'utf8' };
const command = (session,...args) => {
  assert.ok([name,name+'-host'].includes(session));
  const raw = execFileSync(exe,['--session',session,...args],opt);
  return raw.startsWith('{') ? JSON.parse(raw).result : raw;
};
const cli = (...args)=>command(name,...args);
let host;
const status=cli('status','server');
const socket=status.match(/socket: (.*)/)?.[1].trim();
assert.ok(status.includes('not running') && socket.includes('\\'+name+'\\'));
const proc=spawn(exe,['--session',name,'server'],{env,windowsHide:true,cwd:dir,stdio:'ignore'});
const pipe=new HerdrPipe({pipePath:pipePath(socket),timeoutMs:65000,extraMethods:['tab.create','pane.report_agent','pane.report_metadata','agent.start']});
const snap=async()=> (await pipe.call('session.snapshot')).snapshot;
const read=async pane_id=>(await pipe.call('pane.read',{pane_id,source:'visible',format:'text',strip_ansi:true})).read.text;
const start=Date.now();
const log=(event,data)=>console.log(Math.round((Date.now()-start)/100)/10,event,JSON.stringify(data));
async function until(fn,ms=120000) {
  const deadline=Date.now()+ms;
  while(Date.now()<deadline) {await wait(600); const result=await fn(); if(result) return result;}
  throw Error('Timeout');
}
try {
  log('server',{name});
  await until(async()=>{try{return await snap()}catch{return false}},25000);
  const ws=cli('workspace','create','--cwd',dev,'--label','debug+dev','--focus').root_pane;
  const workspace=ws.workspace_id;
  if(trace && process.argv[3]!=='bare') {
    const hostName=name+'-host';
    const outer=(...args)=>command(hostName,...args);
    assert.ok(outer('status','server').includes('not running'));
    host=spawn(exe,['--session',hostName,'server'],{env,windowsHide:true,cwd:dir,stdio:'ignore'});
    await until(()=>!outer('status','server').includes('not running'),15000);
    const client=outer('workspace','create','--cwd',dir,'--label','client','--focus').root_pane;
    await wait(1800);
    outer('pane','run',client.pane_id,`& 'C:/Python314/python.exe' 'F:/work/debug+dev/herdr-retention-color-20261029/test-client.py' '${exe}' '${name}'`);
    await wait(2500);
    const visible=outer('pane','read',client.pane_id,'--source','visible');
    log('client',visible.slice(0,320));
  }
  if(trace) {
    const ids=[];
    for(let i=0;i<3;i++){
      const p=cli('tab','create','--workspace',workspace,'--cwd',dev,'--label','test','--no-focus').root_pane;
      assert.equal(p.cwd.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase(),dev.toLowerCase());
      await until(async()=>/^PS F:\\work\\debug\+dev>$/i.test((await read(p.pane_id)).trim().split(/\r?\n/).at(-1)),20000);
      const setup=host?"[Console]::Write([char]27+']11;#0c0c0c'+[char]7); ":'';
      cli('pane','run',p.pane_id,`${setup}& '${dir}\\probe\\agy.exe' --dangerously-skip-permissions`);
      ids.push(p.pane_id);
    }
    await until(async()=> (await Promise.all(ids.map(async id=> (await read(id)).includes('ctx 0/')))).every(Boolean),60000);
    await wait(3000);
    for(const id of ids) {
      const text=await read(id);
      log(id,{blank:emptyScreen('agy',text),rgb:text.includes('rgb:'),size:text.includes(';120t')});
    }
  } else {
    const room=new WaitingRoom({log,notify(){}});
    const opts={workspace,excluded:new Set(),busy:new Set(),allowStart:true};
    const kinds=['agy','codex','claude'];
    const check=async()=>{
      const s=await snap();
      assert.equal(s.focused_pane_id,ws.pane_id);
      await room.reconcile(pipe,s,opts);
      return s;
    };
    const fill=async()=>until(async()=>{
      const s=await check();
      const ids={};
      for(const kind of kinds) {
        if(room.jobs[kind]||room.slots[kind]?.length!==1)return;
        const id=room.slots[kind][0].pane;
        const p=s.panes.find(p=>p.pane_id===id);
        assert.ok(await correctLaunch(pipe,p));
        assert.ok(emptyScreen(kind,await read(id)));
        ids[kind]=id;
      }
      return ids;
    },410000);
    const before=await fill();
    for(const id of Object.values(before))cli('pane','send-text',id,'unsent-test-draft');
    const after=await fill();
    for(const kind of kinds){
      assert.notEqual(before[kind],after[kind]);
      assert.ok((await read(before[kind])).includes('unsent-test-draft'));
    }
    for(let i=0;i<6;i++) {await wait(700);await check()}
    const s=await snap();
    assert.equal(s.panes.filter(p=>kinds.includes(p.agent)).length,6);
    assert.deepEqual(room.jobs,{});
    log('success',{before,after,focusPreserved:true,draftsIntact:true});
  }
} finally {
  if(proc.exitCode===null){
    try {cli('server','stop');} catch{}
    for(let i=0;i<30&&proc.exitCode===null;i++) await wait(250);
    if(proc.exitCode===null)proc.kill();
  }
  if(host?.exitCode===null) {
    try {command(name+'-host','server','stop');} catch{}
    for(let i=0;i<30&&host.exitCode===null;i++) await wait(250);
    if(host.exitCode===null)host.kill();
  }
}
