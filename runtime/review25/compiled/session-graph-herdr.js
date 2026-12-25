import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { openDatabase } from "./db/client.js";
import { graphContextSchema } from "./session-graph-workflow.js";
import * as z from "zod/v4";
export const callHerdrQueue = input => new Promise((resolve, reject) => {
    const child = spawn(process.env.SESSION_GRAPH_QUEUE_PYTHON || "C:/Python314/python.exe", [process.env.SESSION_GRAPH_QUEUE_ADAPTER || "F:/work/research-build/vikunja-herdr-router/scripts/session-graph-queue.py"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let output = "";
    const timer = setTimeout(() => { child.kill(); reject(Error("队列请求超时；未自动重发，请核对原提交")); }, 30000);
    child.on("error", () => { clearTimeout(timer); reject(Error("无法启动本机 Herdr 队列适配器")); });
    child.stdout.on("data", data => { output += String(data); });
    // stderr is deliberately not exposed: it could include private task material.
    child.stderr.resume();
    child.on("close", () => {
        clearTimeout(timer);
        try {
            const result = JSON.parse(output);
            result.ok ? resolve(result) : reject(Error(result.error || "队列请求失败"));
        }
        catch (error) {
            reject(error instanceof Error ? error : Error("队列响应无法确认"));
        }
    });
    child.stdin.end(JSON.stringify(input));
});
const submitSchema = z.object({
    input: graphContextSchema,
    prompt: z.string().min(1).max(200000),
    opId: z.string().min(8).max(100),
}).strict();
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const observable = (job) => Boolean(job.taskId) &&
    ["queued", "paused", "running", "waiting_input", "needs_review", "completed", "closed", "failed", "unknown", "blocked"].includes(job.phase);
/** TaskQuay submits once; the existing router owns model choice, gates and Herdr.
 * Intent is persisted before the queue side effect. Unknown is never redispatched. */
export class SessionGraphHerdrQueue {
    call;
    database;
    chain = Promise.resolve(undefined);
    lastRefresh = new Map();
    refreshErrors = new Map();
    gates = new Map();
    stateRequests = new Map();
    capabilities;
    info() {
        return this.capabilities ||= this.call({ action: "capabilities" }).catch(error => {
            this.capabilities = undefined;
            throw error;
        });
    }
    constructor(config, call = callHerdrQueue) {
        this.call = call;
        this.database = openDatabase(config.stateDir);
        this.database.sqlite.exec(`CREATE TABLE IF NOT EXISTS sg_herdr_submissions(
      owner TEXT NOT NULL, op_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(owner,op_id))`);
    }
    list(owner) {
        return this.database.sqlite.prepare("SELECT data FROM sg_herdr_submissions WHERE owner=?")
            .all(owner).map(r => JSON.parse(r.data)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    save(owner, opId, job) {
        this.database.sqlite.prepare("INSERT OR REPLACE INTO sg_herdr_submissions VALUES(?,?,?,?)")
            .run(owner, opId, job.fingerprint, JSON.stringify(job));
    }
    state(owner) {
        const existing = this.stateRequests.get(owner);
        if (existing)
            return existing;
        const request = this.readState(owner).finally(() => { this.stateRequests.delete(owner); });
        this.stateRequests.set(owner, request);
        return request;
    }
    webSlot(owner, raw) {
        const input = z.object({
            jobId: z.string().min(8).max(150), operation: z.enum(["reserve", "release", "check"]),
        }).strict().parse(raw);
        return this.call({ action: "web_slot", slotKey: hash([owner, input.jobId]), operation: input.operation });
    }
    async reconcile(owner, opId) {
        const run = async () => {
            const job = this.list(owner).find(j => j.id === opId);
            if (!job || !["intent", "unknown"].includes(job.phase) || job.taskId)
                return { ok: true, submission: job };
            const found = await this.call({ action: "submit", recoverOnly: true, submissionKey: hash([owner, opId]) });
            if (found.taskId) {
                job.taskId = found.taskId;
                job.panelUrl = found.panelUrl;
                job.phase = "queued";
                job.error = "";
                job.updatedAt = new Date().toISOString();
                this.save(owner, opId, job);
            }
            return { ok: true, submission: job };
        };
        const next = this.chain.then(run, run);
        this.chain = next.catch(() => { });
        return next;
    }
    control(owner, raw) {
        const input = z.object({ id: z.string().min(8).max(100), action: z.enum(["cancel", "accept", "pause", "resume"]) }).strict().parse(raw);
        const run = async () => {
            const job = this.list(owner).find(job => job.id === input.id);
            if (!job?.taskId)
                throw Error("原任务尚未确认，不能暂停、取消或验收其他任务");
            const target = { cancel: "cancelled", accept: "accepted", pause: "paused", resume: "queued" }[input.action];
            if (job.phase === target)
                return { ok: true, submission: job };
            const reply = await this.call({ action: input.action, taskId: job.taskId, submissionKey: hash([owner, job.id]) });
            if (reply.phase !== target)
                throw Error("队列未确认操作，请核对原任务");
            job.phase = target;
            job.updatedAt = new Date().toISOString();
            job.error = "";
            if (input.action === "accept")
                job.sessionClosed = true;
            this.save(owner, job.id, job);
            return { ok: true, submission: job };
        };
        const next = this.chain.then(run, run);
        this.chain = next.catch(() => { });
        return next;
    }
    completeNodes(owner, nodeIds) {
        const run = async () => {
            const completed = [];
            for (const job of this.list(owner).filter(job => nodeIds.includes(job.nodeId))) {
                if (job.manualCompletedAt) {
                    completed.push(job);
                    continue;
                }
                // Recover the original intent, never create or re-submit a missing job.
                if (!job.taskId && ["intent", "unknown"].includes(job.phase)) {
                    const found = await this.call({ action: "submit", recoverOnly: true, submissionKey: hash([owner, job.id]) });
                    if (!found.taskId)
                        throw Error("原提交尚未确认；完成已保存，队列清理待重试");
                    job.taskId = found.taskId;
                }
                if (job.taskId) {
                    const reply = await this.call({ action: "manual_complete", taskId: job.taskId, submissionKey: hash([owner, job.id]) });
                    if (reply.phase !== "manual_completed")
                        throw Error("队列未确认手动完成");
                }
                job.manualCompletedAt = new Date().toISOString();
                job.updatedAt = job.manualCompletedAt;
                job.phase = "manual_completed";
                job.error = "";
                this.save(owner, job.id, job);
                completed.push(job);
            }
            return completed;
        };
        const next = this.chain.then(run, run);
        this.chain = next.catch(() => { });
        return next;
    }
    async readState(owner) {
        const capabilities = await this.info();
        const submissions = this.list(owner);
        const age = Date.now() - (this.lastRefresh.get(owner) || 0);
        if ((age < 0 || age > 15000) && submissions.some(observable)) {
            this.lastRefresh.set(owner, Date.now());
            try {
                // Rotate by oldest observation, so old completed sessions remain
                // resumable even when this owner has more than 100 submissions.
                const due = submissions.filter(observable).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).slice(0, 100);
                const reply = await this.call({ action: "status", taskIds: due.map(j => j.taskId) });
                this.gates.set(owner, reply.gate);
                if (!reply.ok || due.some(job => !reply.tasks?.some(task => task.taskId === job.taskId))) {
                    throw Error("Incomplete observation");
                }
                for (const job of submissions) {
                    const latest = this.list(owner).find(current => current.id === job.id);
                    if (latest && (latest.manualCompletedAt || ["cancelled", "accepted"].includes(latest.phase))) {
                        Object.assign(job, latest);
                        continue;
                    }
                    const observed = reply.tasks?.find(t => t.taskId === job.taskId);
                    if (observed) {
                        job.phase = observed.phase;
                        job.result = observed.result;
                        job.agentName = observed.agentName;
                        job.paneId = observed.paneId;
                        job.sessionId = observed.sessionId;
                        job.sessionClosed = observed.sessionClosed;
                        job.lifecycleRevision = observed.lifecycleRevision;
                        job.updatedAt = new Date().toISOString();
                        this.save(owner, job.id, job);
                    }
                }
                this.refreshErrors.delete(owner);
            }
            catch {
                this.refreshErrors.set(owner, "执行状态暂时无法确认；不会自动重发");
            }
        }
        const error = this.refreshErrors.get(owner);
        return { ...capabilities, gate: this.gates.get(owner), submissions: submissions.map(job => ({
                ...job, observationStale: observable(job) && (Boolean(error) || !Number.isFinite(Date.parse(job.updatedAt)) ||
                    Date.now() - Date.parse(job.updatedAt) < 0 ||
                    Date.now() - Date.parse(job.updatedAt) >= 75000),
            })), stale: Boolean(error), error: error || "" };
    }
    submit(owner, raw) {
        const run = async () => {
            const request = submitSchema.parse(raw);
            if (request.input.excluded || !request.prompt.trim())
                throw Error("任务已排除或 Prompt 为空，未提交");
            const fingerprint = hash([request.input, request.prompt]);
            const prior = this.database.sqlite.prepare("SELECT data FROM sg_herdr_submissions WHERE owner=? AND op_id=?")
                .get(owner, request.opId);
            if (prior) {
                const job = JSON.parse(prior.data);
                if (job.fingerprint !== fingerprint)
                    throw Error("重复提交的内容不同，未执行");
                if (["intent", "unknown"].includes(job.phase))
                    throw Error("原提交结果未知，请先核对队列；未自动重发");
                return { ok: true, submission: job, reused: true };
            }
            const active = this.list(owner).find(j => j.nodeId === request.input.nodeId && !["completed", "cancelled", "accepted", "closed", "failed"].includes(j.phase));
            if (active)
                throw Error("此任务已有未结束的 Herdr 提交，请查看原记录");
            const info = await this.info();
            const normalize = (p) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
            if (normalize(request.input.workspaceRoot) !== normalize(info.workspaceRoot || ""))
                throw Error("工作目录不在当前 Herdr 队列授权范围");
            const now = new Date().toISOString();
            const job = { id: request.opId, nodeId: request.input.nodeId, title: request.input.title,
                fingerprint, phase: "intent", createdAt: now, updatedAt: now };
            this.save(owner, request.opId, job);
            try {
                const reply = await this.call({ action: "submit", submissionKey: hash([owner, request.opId]),
                    nodeId: request.input.nodeId, title: request.input.title, prompt: request.prompt, workspaceRoot: request.input.workspaceRoot });
                if (!reply.taskId)
                    throw Error("队列未返回任务标识");
                job.taskId = reply.taskId;
                job.panelUrl = reply.panelUrl;
                job.phase = "queued";
            }
            catch (error) {
                job.phase = "unknown";
                job.error = error instanceof Error ? error.message : "原提交无法确认；未自动重发";
            }
            job.updatedAt = new Date().toISOString();
            this.save(owner, request.opId, job);
            return { ok: true, submission: job };
        };
        const next = this.chain.then(run, run);
        this.chain = next.catch(() => { });
        return next;
    }
    async close() { await this.chain; this.database.close(); }
}
