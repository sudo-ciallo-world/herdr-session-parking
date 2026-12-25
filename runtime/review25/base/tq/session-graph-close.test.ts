import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionGraphAgents } from "./session-graph-agents.js";

test("explicit close verifies native identity, protects sibling panes and confirms disappearance", async () => {
  const dir=await mkdtemp(join(tmpdir(),"TEST-ONLY-close-"));
  let panes:any[]=[{pane_id:"TEST:p1",tab_id:"TEST:t1",terminal_id:"term1",agent:"codex",
    agent_status:"blocked",agent_session:{kind:"id",value:"test-session"},title:"TEST ONLY"}];
  let closes=0;
  const service=new SessionGraphAgents({stateDir:dir} as any,{call:async(method, params:any)=>{
    if(method==="pane.list")return {panes:structuredClone(panes)};
    if(method==="pane.get")return {pane:structuredClone(panes.find(p=>p.pane_id===params.pane_id))};
    if(method==="tab.close"){assert.equal(params.tab_id,"TEST:t1");closes++;panes=[];return {};}
    throw Error("Unexpected "+method);
  }});
  try {
    const [s]=(await service.list()).sessions;
    const input={conversationId:s.id,paneId:s.paneId,terminalId:s.terminalId,sessionId:s.sessionId,confirmed:true};
    await assert.rejects(service.closeSession({...input,terminalId:"wrong"}),/身份/);
    panes.push({...panes[0],pane_id:"TEST:p2"});
    await assert.rejects(service.closeSession(input),/其他窗口/);
    panes.pop();
    const result=await service.closeSession(input);
    assert.equal(result.closed,true);assert.equal(closes,1);
    assert.equal((await service.closeSession(input)).closed,true);assert.equal(closes,1);
  } finally {await service.close();await rm(dir,{recursive:true,force:true});}
});
