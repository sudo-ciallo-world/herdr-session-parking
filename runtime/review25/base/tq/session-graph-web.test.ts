import test from "node:test";
import assert from "node:assert/strict";
import { SessionGraphWeb } from "./session-graph-web.js";
import type { SessionGraphWorkflow } from "./session-graph-workflow.js";

test("legacy web jobs never create tabs or send prompts through CDP", async () => {
  for (const webTargetId of [undefined, "TEST_ONLY_existing_blank"]) {
    const job = {id:"TEST_ONLY",owner:"TEST_ONLY",phase:"running",revision:1,webTargetId,webSubmission:"new"};
    let calls=0, feedback="";
    const original=globalThis.fetch;
    globalThis.fetch=async()=>{calls++;throw Error("Unexpected network");};
    const workflow={
      pendingWeb:()=>job.phase==="running"?[job]:[],
      get:()=>job,
      action:async (_owner: string,_id: string,action:{text:string})=>{
        feedback=action.text;job.phase="blocked";
      },
    } as unknown as SessionGraphWorkflow;
    const web=new SessionGraphWeb(workflow);
    try {
      await (web as unknown as {tick():Promise<void>}).tick();
      assert.equal(calls,0);
      assert.equal(job.phase,"blocked");
      assert.match(feedback,/日常浏览器/);
    } finally {await web.close();globalThis.fetch=original;}
  }
});
