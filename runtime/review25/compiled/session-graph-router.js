import express from "express";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { graphAgents, SessionGraphWorkflow } from "./session-graph-workflow.js";
import { SessionGraphWeb } from "./session-graph-web.js";
import { SessionGraphHerdrQueue } from "./session-graph-herdr.js";
import { SessionGraphAgents, herdrCall } from "./session-graph-agents.js";
import { HerdrChangeFeed } from "./session-graph-herdr-changes.js";
const digest = (s) => createHash("sha256").update(s).digest();
/** Only explicitly paired extension origins may use this local execution surface.
 * The tunnel, generic websites and unauthenticated localhost requests are denied. */
export function createSessionGraphRouter(config, supplied, sourceAgents, suppliedChanges) {
    const workflow = supplied ?? new SessionGraphWorkflow(config, graphAgents(config));
    const web = new SessionGraphWeb(workflow);
    const herdr = new SessionGraphHerdrQueue(config);
    const agents = sourceAgents || new SessionGraphAgents(config);
    const herdrChanges = suppliedChanges || new HerdrChangeFeed({ list: () => herdrCall("pane.list"),
        onChange: () => agents.invalidateInventory() });
    const router = express.Router();
    const pairingAttempts = new Map();
    router.use((req, res, next) => {
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
        const origin = req.headers.origin || "";
        if (!local || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || "") ||
            req.headers.forwarded || req.headers["x-forwarded-for"] ||
            !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
            res.status(403).json({ error: "仅允许本机已配对的 Session Graph 扩展" });
            return;
        }
        res.locals.owner = origin;
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Graph-Token");
        res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
        res.setHeader("Vary", "Origin");
        res.setHeader("Cache-Control", "no-store");
        if (req.method === "OPTIONS") {
            res.sendStatus(204);
            return;
        }
        if (req.method !== "POST" || !req.is("application/json")) {
            res.sendStatus(415);
            return;
        }
        next();
    });
    router.use((req, res, next) => {
        if (config.toolsReadOnly && ["/complete", "/plan", "/action", "/policy/save", "/herdr/submit", "/web/slot", "/herdr/reconcile", "/herdr/control", "/herdr/reply", "/herdr/reply/resolve", "/herdr/close"].includes(req.path)) {
            res.status(403).json({ error: "Taskquay 当前为只读模式，未启动或修改任务" });
            return;
        }
        next();
    });
    router.use(express.json({ limit: "3mb" }));
    router.post("/pair", (req, res) => {
        const key = "local";
        let attempt = pairingAttempts.get(key);
        if (!attempt || Date.now() - attempt.at > 60000) {
            attempt = { count: 0, at: Date.now() };
            pairingAttempts.set(key, attempt);
        }
        if (++attempt.count > 8) {
            res.status(429).json({ error: "配对尝试过多，请稍后手动重试" });
            return;
        }
        if (typeof req.body.ownerToken !== "string" || !timingSafeEqual(digest(req.body.ownerToken), digest(config.oauth.ownerToken))) {
            res.status(401).json({ error: "Taskquay 管理密码不正确" });
            return;
        }
        const token = randomBytes(32).toString("hex");
        workflow.token(res.locals.owner, token);
        res.json({ token });
    });
    // Liveness only: no task contents, credentials or execution authority.
    router.post("/health", (_req, res) => res.json({ online: true, integration: "session-graph", checkedAt: new Date().toISOString() }));
    router.use((req, res, next) => {
        if (!workflow.authenticate(res.locals.owner, String(req.headers["x-graph-token"] || ""))) {
            res.status(401).json({ error: "请先连接 Taskquay" });
            return;
        }
        next();
    });
    const run = (fn) => (req, res) => {
        Promise.resolve().then(() => fn(req, res.locals.owner)).then((value) => res.json(value)).catch((error) => res.status(409).json({ error: error instanceof Error ? error.message : "操作失败；未自动重试" }));
    };
    router.post("/state", run(async (_req, owner) => ({ jobs: workflow.list(owner), diagnostics: await workflow.diagnostics() })));
    router.post("/complete", run(async (req, owner) => {
        const nodeIds = req.body.nodeIds;
        if (!Array.isArray(nodeIds) || !nodeIds.length || nodeIds.length > 500 ||
            nodeIds.some(id => typeof id !== "string" || !id || id.length > 1000))
            throw Error("无效的任务标识");
        const jobs = await workflow.completeNodes(owner, nodeIds);
        const submissions = await herdr.completeNodes(owner, nodeIds);
        return { ok: true, jobs, submissions };
    }));
    router.post("/herdr/state", run((_req, owner) => herdr.state(owner)));
    router.post("/herdr/sessions", run(() => agents.list()));
    // Long-poll: returns as soon as Herdr reports a focus/status change, else after waitSeconds.
    router.post("/herdr/changes", run(req => herdrChanges.changes(req.body.after, req.body.waitSeconds)));
    router.post("/herdr/session", run(req => agents.session(req.body)));
    router.post("/herdr/input", run(req => agents.input(req.body)));
    router.post("/herdr/close", run(req => agents.closeSession(req.body)));
    router.post("/herdr/reply", run((req, owner) => agents.reply(owner, req.body)));
    router.post("/herdr/reply/resolve", run((req, owner) => agents.resolveReply(owner, req.body)));
    router.post("/herdr/submit", run((req, owner) => herdr.submit(owner, req.body)));
    router.post("/herdr/control", run((req, owner) => herdr.control(owner, req.body)));
    router.post("/herdr/reconcile", run((req, owner) => {
        if (typeof req.body.opId !== "string" || req.body.opId.length > 100)
            throw Error("Invalid operation identity");
        return herdr.reconcile(owner, req.body.opId);
    }));
    router.post("/web/slot", run((req, owner) => herdr.webSlot(owner, req.body)));
    router.post("/policy", run(() => workflow.policy()));
    router.post("/policy/save", run((req) => workflow.savePolicy(req.body.value, req.body.expectedHash)));
    router.post("/plan", run((req, owner) => {
        if (typeof req.body.opId !== "string" || req.body.opId.length < 8 || req.body.opId.length > 100)
            throw new Error("缺少操作 ID");
        return workflow.create(owner, req.body.input, req.body.opId);
    }));
    router.post("/action", run(async (req, owner) => {
        const result = await workflow.action(owner, String(req.body.id), req.body.action);
        web.wake();
        return result;
    }));
    workflow.start();
    web.wake();
    return { router, close: async () => { herdrChanges.close(); await web.close(); await agents.close(); await herdr.close(); await workflow.close(); } };
}
