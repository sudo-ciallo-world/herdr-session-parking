import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {SessionGraphHerdrQueue,type QueueCall} from "./session-graph-herdr.js";
import type {ServerConfig} from "./config.js";
import {openDatabase} from "./db/client.js";

const input={nodeId:"TEST-ONLY-node",title:"TEST ONLY",context:"完整原文",sourcesComplete:true,
  excluded:false,valueReason:"",workspaceRoot:"F:/TEST-ONLY"};
test("manual completion uses non-killing queue control and survives stale status", async () => {
  const dir=await mkdtemp(join(tmpdir(),"sg-manual-complete-")), calls:Record<string,unknown>[]=[];
  const queue=new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig,async p=>{
    calls.push(p);
    if(p.action==="capabilities")return {ok:true,workspaceRoot:input.workspaceRoot};
    if(p.action==="submit")return {ok:true,taskId:990};
    if(p.action==="manual_complete")return {ok:true,phase:"manual_completed"};
    if(p.action==="status")return {ok:true,tasks:[{taskId:990,phase:"waiting_input"}]};
    throw Error("Unexpected operation");
  });
  try {
    await queue.submit("owner",{input,prompt:"TEST ONLY",opId:"TEST-manual-complete"});
    assert.deepEqual(await queue.completeNodes("other",[input.nodeId]),[]);
    const [done]=await queue.completeNodes("owner",[input.nodeId]);
    assert.equal(done.phase,"manual_completed");
    assert.equal((await queue.state("owner")).submissions[0].phase,"manual_completed");
    await queue.completeNodes("owner",[input.nodeId]);
    assert.equal(calls.filter(c=>c.action==="manual_complete").length,1);
    assert.equal(calls.some(c=>["accept","cancel","close"].includes(String(c.action))),false);
  } finally {await queue.close();await rm(dir,{recursive:true,force:true});}
});
test("queue cancellation is owner-scoped, persistent, and cannot be overwritten by an in-flight poll",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-control-"));
  let release:((value:any)=>void)|undefined;
  let controls=0;
  const call:QueueCall=async p=>{
    if(p.action==="capabilities")return {ok:true,workspaceRoot:input.workspaceRoot};
    if(p.action==="submit")return {ok:true,taskId:993};
    if(p.action==="status")return new Promise(resolve=>{release=resolve;});
    controls++;return {ok:true,phase:p.action==="cancel"?"cancelled":"accepted"};
  };
  let queue=new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig,call);
  try{
    await queue.submit("owner",{input,prompt:"TEST",opId:"TEST-control"});
    await assert.rejects(queue.control("other",{id:"TEST-control",action:"cancel"}));
    const poll=queue.state("owner");
    while(!release)await new Promise(resolve=>setImmediate(resolve));
    await queue.control("owner",{id:"TEST-control",action:"cancel"});
    release({ok:true,tasks:[{taskId:993,phase:"running",result:"old observation"}]});
    assert.equal((await poll).submissions[0].phase,"cancelled");
    await queue.close();queue=new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig,call);
    await queue.control("owner",{id:"TEST-control",action:"cancel"});
    assert.equal(controls,1);
  }finally{await queue.close();await rm(dir,{recursive:true,force:true});}
});
test("reconcile recovers a persisted marker without submitting twice and isolates owners", async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-herdr-reconcile-"));
  const calls:Record<string,unknown>[]=[];
  const call:QueueCall=async p=>{
    calls.push(p);
    if(p.action==="capabilities")return {ok:true,workspaceRoot:input.workspaceRoot};
    if(p.recoverOnly)return {ok:true,taskId:901};
    throw Error("TEST ONLY ambiguous response");
  };
  const queue=new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig,call);
  try {
    await queue.submit("owner",{input,prompt:"TEST ONLY",opId:"TEST-ONLY-reconcile"});
    assert.equal((await queue.reconcile("other","TEST-ONLY-reconcile")).submission,undefined);
    assert.equal((await queue.reconcile("owner","TEST-ONLY-reconcile")).submission?.taskId,901);
    await queue.reconcile("owner","TEST-ONLY-reconcile");
    assert.equal(calls.filter(c=>c.action==="submit"&&!c.recoverOnly).length,1);
    assert.equal(calls.filter(c=>c.recoverOnly).length,1);
    assert.equal(calls.find(c=>c.recoverOnly)?.submissionKey,calls.find(c=>c.action==="submit")?.submissionKey);
  } finally {await queue.close();await rm(dir,{recursive:true,force:true});}
});
test("web slots use owner-scoped keys and reject unknown operations", async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-web-slots-")), calls:Record<string,unknown>[]=[];
  const queue=new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig,async p=>{
    calls.push(p);return {ok:true,allowed:true};
  });
  try {
    await queue.webSlot("one",{jobId:"TEST-ONLY-web",operation:"reserve"});
    await queue.webSlot("one",{jobId:"TEST-ONLY-web",operation:"release"});
    await queue.webSlot("two",{jobId:"TEST-ONLY-web",operation:"check"});
    assert.equal(calls[0].slotKey,calls[1].slotKey);
    assert.notEqual(calls[0].slotKey,calls[2].slotKey);
    assert.throws(()=>queue.webSlot("one",{jobId:"TEST-ONLY-web",operation:"send"}));
  } finally {await queue.close();await rm(dir,{recursive:true,force:true});}
});
test("failed observation remains stale throughout the refresh cooldown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sg-herdr-stale-"));
  const call: QueueCall = async p => {
    if (p.action === "capabilities") return {ok:true, workspaceRoot:input.workspaceRoot};
    if (p.action === "submit") return {ok:true, taskId:991};
    throw Error("TEST ONLY offline");
  };
  const queue = new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig, call);
  try {
    await queue.submit("owner", {input, prompt:"TEST ONLY", opId:"TEST-ONLY-stale"});
    assert.equal((await queue.state("owner")).stale, true);
    assert.equal((await queue.state("owner")).stale, true);
  } finally { await queue.close(); await rm(dir, {recursive:true, force:true}); }
});
test("concurrent observation is coalesced and only a complete successful reply clears stale", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sg-herdr-observation-"));
  let clock = Date.now(), polls = 0, complete = false;
  const originalNow = Date.now;
  const call: QueueCall = async p => {
    if (p.action === "capabilities") return {ok:true, workspaceRoot:input.workspaceRoot};
    if (p.action === "submit") return {ok:true, taskId:992};
    polls++;
    return {ok:true, tasks:complete ? [{taskId:992, phase:"running", result:"TEST ONLY"}] : []};
  };
  const queue = new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig, call);
  try {
    Date.now = () => clock;
    await queue.submit("owner", {input, prompt:"TEST ONLY", opId:"TEST-ONLY-observation"});
    const results = await Promise.all([queue.state("owner"), queue.state("owner")]);
    assert.equal(polls, 1);
    assert.ok(results.every(result => result.stale && result.submissions[0].observationStale));
    complete = true;
    assert.equal((await queue.state("owner")).stale, true);
    clock += 16000;
    const fresh = await queue.state("owner");
    assert.equal(fresh.stale, false);
    assert.equal(fresh.submissions[0].observationStale, false);
    assert.equal(polls, 2);
  } finally {
    Date.now = originalNow;
    await queue.close(); await rm(dir, {recursive:true, force:true});
  }
});
test("concurrent duplicate approval creates one queue task and survives restart",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-herdr-test-"));
  let calls=0;
  const call:QueueCall=async p=>p.action==="capabilities" ? {ok:true,workspaceRoot:input.workspaceRoot} :
    p.action==="status" ? {ok:true,tasks:[{taskId:91,phase:"completed",result:"TEST ONLY result"}]} :
    (calls++,{ok:true,taskId:91,panelUrl:"http://127.0.0.1:3456/"});
  const config={stateDir:dir} as ServerConfig;
  let queue=new SessionGraphHerdrQueue(config,call);
  try{
    const req={input,prompt:"TEST ONLY approved",opId:"TEST-ONLY-operation"};
    const [a,b]=await Promise.all([queue.submit("owner",req),queue.submit("owner",req)]);
    assert.equal(a.submission.taskId,91);assert.equal(b.submission.taskId,91);assert.equal(calls,1);
    await assert.rejects(()=>queue.submit("owner",{...req,prompt:"changed"}),/内容不同/);
    await assert.rejects(()=>queue.submit("owner",{...req,opId:"TEST-OTHER-operation"}),/未结束/);
    await queue.close();queue=new SessionGraphHerdrQueue(config,call);
    assert.equal((await queue.submit("owner",req)).submission.taskId,91);assert.equal(calls,1);
    assert.equal((await queue.state("owner")).submissions[0].phase,"completed");
  }finally{await queue.close();await rm(dir,{recursive:true,force:true});}
});

test("uncertain side effect is recorded and is never automatically redispatched",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-herdr-unknown-"));let calls=0;
  const call:QueueCall=async p=>{
    if(p.action==="capabilities")return {ok:true,workspaceRoot:input.workspaceRoot};
    calls++;throw Error("TEST ONLY response lost");
  };
  const queue=new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig,call);
  try{
    const req={input,prompt:"TEST ONLY",opId:"TEST-ONLY-unknown"};
    assert.equal((await queue.submit("owner",req)).submission.phase,"unknown");
    await assert.rejects(()=>queue.submit("owner",req),/未自动重发/);assert.equal(calls,1);
    await assert.rejects(()=>queue.submit("owner",{...req,opId:"TEST-ONLY-excluded",input:{...input,excluded:true}}),/排除/);
  }finally{await queue.close();await rm(dir,{recursive:true,force:true});}
});

test("cancelled receipts remain in history without polling deleted tasks or blocking a new operation",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-herdr-cancelled-"));
  const calls:Record<string,unknown>[]=[];
  const call:QueueCall=async p=>{
    calls.push(p);
    if(p.action==="capabilities")return {ok:true,workspaceRoot:input.workspaceRoot};
    if(p.action==="status")return {ok:true,tasks:[{taskId:92,phase:"completed",result:"TEST ONLY"}]};
    return {ok:true,taskId:calls.filter(c=>c.action==="submit").length===1 ? 91 : 92};
  };
  const config={stateDir:dir} as ServerConfig;
  const queue=new SessionGraphHerdrQueue(config,call);
  try{
    const req={input,prompt:"TEST ONLY",opId:"TEST-ONLY-cancelled"};
    const result=await queue.submit("owner",req);
    const db=openDatabase(dir);
    try{
      const cancelled={...result.submission,phase:"cancelled"};
      db.sqlite.prepare("UPDATE sg_herdr_submissions SET data=? WHERE owner=? AND op_id=?")
        .run(JSON.stringify(cancelled),"owner",req.opId);
    }finally{db.close();}
    assert.equal((await queue.state("owner")).submissions[0].phase,"cancelled");
    assert.equal(calls.filter(c=>c.action==="status").length,0);
    await queue.submit("owner",{...req,opId:"TEST-ONLY-next"});
    const state=await queue.state("owner");
    assert.deepEqual(calls.find(c=>c.action==="status")?.taskIds,[92]);
    assert.equal(state.submissions.find(j=>j.taskId===91)?.phase,"cancelled");
  }finally{await queue.close();await rm(dir,{recursive:true,force:true});}
});

test("waiting questions stay observable in one retained Herdr session after restart",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-herdr-waiting-"));
  let phase="waiting_input",polls=0;
  const call:QueueCall=async p=>{
    if(p.action==="capabilities")return {ok:true,workspaceRoot:input.workspaceRoot};
    if(p.action==="status"){polls++;return {ok:true,tasks:[{
      taskId:93,phase,result:"TEST ONLY question in Herdr",agentName:"vhr-test",paneId:"TEST:p1"}]};}
    return {ok:true,taskId:93};
  };
  const config={stateDir:dir} as ServerConfig;
  let queue=new SessionGraphHerdrQueue(config,call);
  try{
    await queue.submit("owner",{input,prompt:"TEST ONLY",opId:"TEST-ONLY-waiting"});
    let state=await queue.state("owner");
    assert.equal(state.submissions[0].phase,"waiting_input");
    assert.equal(state.submissions[0].agentName,"vhr-test");
    await queue.close();queue=new SessionGraphHerdrQueue(config,call);
    phase="completed";
    state=await queue.state("owner");
    assert.equal(state.submissions[0].phase,"completed");
    assert.equal(polls,2);
  }finally{await queue.close();await rm(dir,{recursive:true,force:true});}
});

test("completed session keeps polling and resumes the same task without submission",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-herdr-resume-"));
  let phase="completed",revision=1,submits=0;
  const call:QueueCall=async p=>{
    if(p.action==="capabilities")return {ok:true,workspaceRoot:input.workspaceRoot};
    if(p.action==="status")return {ok:true,tasks:[{taskId:94,phase,result:"TEST ONLY",
      sessionId:"TEST-session",sessionClosed:phase==="completed",lifecycleRevision:revision}]};
    submits++;return {ok:true,taskId:94};
  };
  const config={stateDir:dir} as ServerConfig;
  let queue=new SessionGraphHerdrQueue(config,call);
  try{
    await queue.submit("owner",{input,prompt:"TEST ONLY",opId:"TEST-ONLY-resume"});
    assert.equal((await queue.state("owner")).submissions[0].sessionClosed,true);
    await queue.close();queue=new SessionGraphHerdrQueue(config,call);
    phase="waiting_input";revision=2;
    const job=(await queue.state("owner")).submissions[0];
    assert.equal(job.phase,"waiting_input");assert.equal(job.taskId,94);
    assert.equal(job.lifecycleRevision,2);assert.equal(job.sessionClosed,false);
    assert.equal(submits,1);
  }finally{await queue.close();await rm(dir,{recursive:true,force:true});}
});
test("queue pause and resume round-trip through the router without cancelling",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sg-pause-"));
  const actions:unknown[]=[];
  const call:QueueCall=async p=>{
    if(p.action==="capabilities")return {ok:true,workspaceRoot:input.workspaceRoot};
    if(p.action==="submit")return {ok:true,taskId:994};
    actions.push(p.action);
    return {ok:true,phase:({pause:"paused",resume:"queued"} as Record<string,string>)[String(p.action)]};
  };
  const queue=new SessionGraphHerdrQueue({stateDir:dir} as ServerConfig,call);
  try{
    await queue.submit("owner",{input,prompt:"TEST",opId:"TEST-pause"});
    assert.equal((await queue.control("owner",{id:"TEST-pause",action:"pause"})).submission.phase,"paused");
    await queue.control("owner",{id:"TEST-pause",action:"pause"});
    assert.equal((await queue.control("owner",{id:"TEST-pause",action:"resume"})).submission.phase,"queued");
    assert.deepEqual(actions,["pause","resume"]);
  }finally{await queue.close();await rm(dir,{recursive:true,force:true});}
});
