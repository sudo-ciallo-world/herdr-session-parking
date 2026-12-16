"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SessionGraphAgents = exports.conversationId = exports.Transcript = void 0;
exports.herdrCall = herdrCall;
const node_net_1 = __importDefault(require("node:net"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
const promises_1 = require("node:fs/promises");
const node_string_decoder_1 = require("node:string_decoder");
const node_crypto_1 = require("node:crypto");
const z = __importStar(require("zod/v4"));
const client_js_1 = require("./db/client.js");
const text = (content) => typeof content === "string" ? content :
    Array.isArray(content) ? content.filter(c => c?.type !== "thinking" && c?.type !== "reasoning")
        .map(c => c?.text || "").filter(Boolean).join("\n") : "";
const rootEvent = (p) => !p.root_turn_id || p.root_turn_id === p.turn_id;
/** Incremental source reader. Only user-visible text crosses the Graph boundary. */
class Transcript {
    file;
    session;
    agent;
    offset = 0;
    line = 0;
    remainder = "";
    decoder = new node_string_decoder_1.StringDecoder("utf8");
    identity = "";
    messages = new Map();
    turn = "";
    verified = false;
    revision = 0;
    questionCalls = new Map();
    parents = new Map();
    leaf = "";
    nativeState = "";
    fileVersion = "";
    failure;
    agyAnswer;
    constructor(file, session, agent) {
        this.file = file;
        this.session = session;
        this.agent = agent;
    }
    put(id, role, value, at, streaming = false, parentId) {
        if (!value.trim())
            return;
        const old = this.messages.get(id);
        const message = { id, role, text: value, capturedAt: at,
            streaming, locator: { ordinal: old?.locator.ordinal ?? this.line },
            turnId: this.turn, ...(parentId ? { parentId } : {}) };
        if (JSON.stringify(old) !== JSON.stringify(message)) {
            this.messages.set(id, message);
            this.revision++;
        }
    }
    consume(row) {
        if (this.agent === "agy") {
            if (!Number.isSafeInteger(row.step_index) || row.step_index < 0 || typeof row.type !== "string")
                return;
            // AGY records have no session header; locate confines this reader to the native UUID's own transcript.
            this.verified = true;
            const at = Date.parse(row.created_at || "") || 0;
            if (row.type === "USER_INPUT" && row.source === "USER_EXPLICIT") {
                this.flushAgyAnswer();
                this.agyAnswer = undefined;
                this.turn = `agy:${row.step_index}`;
                if (typeof row.content === "string")
                    this.put(this.turn, "user", row.content, at);
            }
            else if (row.type === "PLANNER_RESPONSE" && row.source === "MODEL") {
                this.agyAnswer = row.status === "DONE" && !row.tool_calls?.length && typeof row.content === "string"
                    ? { id: `agy-final:${row.step_index}`, text: row.content, at } : undefined;
            }
            return;
        }
        const p = row.payload || {};
        const at = Date.parse(row.timestamp || "") || 0;
        if (row.type === "session_meta") {
            if ((p.id || p.session_id) !== this.session)
                throw Error("会话原文身份不匹配");
            this.verified = true;
        }
        else if (row.type === "session") {
            if (row.id && row.id !== this.session)
                throw Error("会话原文身份不匹配");
            this.verified = true;
        }
        if (row.type === "event_msg" && rootEvent(p)) {
            if (p.type === "task_started") {
                this.turn = p.turn_id;
                this.nativeState = "working";
                this.questionCalls.clear();
            }
            if (["task_complete", "turn_aborted"].includes(p.type) && p.turn_id === this.turn) {
                this.nativeState = p.type === "turn_aborted" ? "interrupted" : "idle";
                for (const m of this.messages.values())
                    if (m.turnId === this.turn && m.streaming) {
                        m.streaming = false;
                        this.revision++;
                    }
                if (p.last_agent_message && ![...this.messages.values()].some(m => m.turnId === this.turn && m.role === "assistant" && m.text === p.last_agent_message)) {
                    this.put(`final:${this.turn}`, "assistant", p.last_agent_message, at);
                }
            }
        }
        if (row.type === "response_item") {
            if (p.type === "message" && ["user", "assistant"].includes(p.role)) {
                if (p.role === "assistant" && ["commentary", "analysis"].includes(p.phase || p.channel))
                    return;
                this.put(p.id || `${this.turn}:${p.role}:${row.ordinal ?? this.line}`, p.role, text(p.content), at, p.role === "assistant" && this.nativeState === "working");
            }
            if (p.type === "function_call" && /(?:^|\.)request_user_input(?:_async)?$/.test(p.name || "")) {
                try {
                    this.questionCalls.set(p.call_id, JSON.parse(p.arguments).questions || []);
                }
                catch { }
            }
            if (p.type === "function_call_output" && this.questionCalls.has(p.call_id)) {
                try {
                    const result = JSON.parse(p.output);
                    if (result.answers || result.error || result.accepted === false)
                        this.questionCalls.delete(p.call_id);
                }
                catch { }
            }
            if (p.type === "message" && p.role === "user") {
                for (const match of text(p.content).matchAll(/<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>/g)) {
                    try {
                        for (const answer of JSON.parse(match[1])) {
                            const [tool, call, index] = JSON.parse(answer.questionItemId);
                            if (tool === "request_user_input_async" && answer.answer?.trim()) {
                                const questions = this.questionCalls.get(call);
                                if (questions) {
                                    questions[index] = null;
                                    if (!questions.some(Boolean))
                                        this.questionCalls.delete(call);
                                }
                            }
                        }
                    }
                    catch { }
                }
            }
        }
        // Pi and OMP keep branches as a parent-linked append-only session.
        if (row.id && Object.hasOwn(row, "parentId")) {
            this.parents.set(row.id, row.parentId || null);
            this.leaf = row.id;
        }
        const message = row.message;
        if (row.type === "message" && message && ["user", "assistant"].includes(message.role)) {
            this.put(row.id || `line:${this.line}`, message.role, text(message.content), Number(message.timestamp) || at, message.role === "assistant" &&
                (message.stopReason !== "stop" || Boolean(message.content?.some?.((c) => ["toolCall", "tool_use"].includes(c.type)))), row.parentId);
            if (message.role === "assistant")
                this.nativeState = message.stopReason === "stop" ? "idle" : "working";
            if (message.role === "user") {
                this.nativeState = "working";
                this.questionCalls.clear();
            }
            for (const call of Array.isArray(message.content) ? message.content : []) {
                if (call.type === "toolCall" && /(?:^|\.)request_user_input(?:_async)?$/.test(call.name || ""))
                    this.questionCalls.set(call.id, call.arguments?.questions || []);
            }
        }
        // Claude's durable message envelope (tool results have no visible text).
        if (["user", "assistant"].includes(row.type) && row.message) {
            if (row.sessionId && row.sessionId !== this.session)
                throw Error("会话原文身份不匹配");
            this.verified = true;
            this.put(row.uuid || row.message.id || `line:${this.line}`, row.type, text(row.message.content), at);
        }
    }
    flushAgyAnswer() {
        if (this.agyAnswer)
            this.put(this.agyAnswer.id, "assistant", this.agyAnswer.text, this.agyAnswer.at);
    }
    async read() {
        if (node_path_1.default.extname(this.file).toLowerCase() === ".json")
            return this.readJson();
        const handle = await (0, promises_1.open)(this.file, "r");
        try {
            const info = await handle.stat();
            const identity = `${info.ino}:${info.birthtimeMs}`;
            if (identity !== this.identity || info.size < this.offset) {
                this.identity = identity;
                this.offset = 0;
                this.line = 0;
                this.remainder = "";
                this.decoder = new node_string_decoder_1.StringDecoder("utf8");
                this.messages.clear();
                this.parents.clear();
                this.questionCalls.clear();
                this.leaf = "";
                this.turn = "";
                this.nativeState = "";
                this.verified = false;
                this.failure = undefined;
                this.agyAnswer = undefined;
                this.revision++;
            }
            if (this.failure)
                throw this.failure;
            // Bound each read; the caller continues until caught up, without dropping a tail.
            const buffer = Buffer.alloc(Math.min(4 * 1024 * 1024, info.size - this.offset));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.offset);
            this.offset += bytesRead;
            const lines = (this.remainder + this.decoder.write(buffer.subarray(0, bytesRead))).split("\n");
            this.remainder = lines.pop() || "";
            for (const line of lines) {
                this.line++;
                if (!line.trim())
                    continue;
                let row;
                try {
                    row = JSON.parse(line.replace(/^\uFEFF/, ""));
                }
                catch {
                    this.failure = Error("会话原文包含损坏记录，未推断完成");
                    throw this.failure;
                }
                try {
                    this.consume(row);
                }
                catch (error) {
                    this.failure = error;
                    throw error;
                }
            }
            const branch = new Set();
            let parent = this.leaf;
            while (parent && !branch.has(parent)) {
                branch.add(parent);
                parent = this.parents.get(parent);
            }
            const messages = [...this.messages.values()].filter(m => !this.parents.has(m.id) || branch.has(m.id));
            if (this.agyAnswer?.text.trim() && this.offset === info.size && !this.remainder) {
                const answer = this.agyAnswer;
                messages.push({ id: answer.id, role: "assistant", text: answer.text, capturedAt: answer.at,
                    streaming: false, locator: { ordinal: Number(answer.id.slice("agy-final:".length)) + 1 }, turnId: this.turn });
            }
            if (!this.verified && this.offset === info.size && !this.remainder)
                throw Error("原文缺少可验证的会话身份，未导入");
            return { messages, revision: `${this.identity}:${this.revision}:${this.agyAnswer?.id ?? ""}`, more: this.offset < info.size,
                partial: Boolean(this.remainder), verified: this.verified, nativeState: this.nativeState,
                questions: [...this.questionCalls.entries()].flatMap(([callId, questions]) => questions.flatMap((question, index) => question ? [{ callId, index, ...question }] : [])) };
        }
        finally {
            await handle.close();
        }
    }
    async readJson() {
        const info = await (0, promises_1.stat)(this.file);
        if (info.size > 64 * 1024 * 1024)
            throw Error("JSON 会话超过 64 MB，未截断导入");
        const version = `${info.ino}:${info.mtimeMs}:${info.size}`;
        if (version !== this.fileVersion) {
            const source = JSON.parse(await (0, promises_1.readFile)(this.file, "utf8"));
            if (source.sessionId !== this.session && source.id !== this.session)
                throw Error("会话原文身份不匹配");
            if (!Array.isArray(source.messages))
                throw Error("不支持的 JSON 会话格式");
            this.messages.clear();
            this.line = 0;
            for (const message of source.messages) {
                this.line++;
                const role = message.type === "gemini" ? "assistant" : message.role || message.type;
                if (!["user", "assistant"].includes(role))
                    continue;
                this.put(message.id || `message:${this.line}`, role, text(message.content), Date.parse(message.timestamp || "") || 0, false);
            }
            this.fileVersion = version;
            this.verified = true;
            this.revision++;
        }
        return { messages: [...this.messages.values()], revision: `${version}:${this.revision}`,
            more: false, partial: false, verified: true, nativeState: "", questions: [] };
    }
}
exports.Transcript = Transcript;
/** Fixed local socket methods; no command, path or arbitrary method from HTTP. */
function herdrCall(method, params = {}) {
    if (!["pane.list", "pane.get", "agent.prompt", "agent.read", "pane.send_text", "pane.send_keys",
        "pane.process_info", "tab.close"].includes(method))
        return Promise.reject(Error("不支持的 Herdr 操作"));
    const socketPath = process.env.HERDR_SOCKET_PATH || node_path_1.default.join(process.env.APPDATA || node_os_1.default.homedir(), "herdr", "herdr.sock");
    const address = process.platform === "win32" && !socketPath.startsWith("\\\\.\\pipe\\") ? "\\\\.\\pipe\\" + socketPath : socketPath;
    return new Promise((resolve, reject) => {
        const socket = node_net_1.default.createConnection(address), id = (0, node_crypto_1.randomUUID)();
        let buffer = "", settled = false;
        const finish = (error, value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            error ? reject(error) : resolve(value);
        };
        const timer = setTimeout(() => finish(Error("Herdr 响应超时，操作未自动重发")), 6000);
        socket.setEncoding("utf8");
        socket.on("connect", () => socket.write(JSON.stringify({ id, method, params }) + "\n"));
        socket.on("error", () => finish(Error("无法连接本机 Herdr")));
        socket.on("close", () => finish(Error("Herdr 连接中断，操作未自动重发")));
        socket.on("data", chunk => {
            buffer += chunk;
            if (buffer.length > 8 * 1024 * 1024) {
                finish(Error("Herdr 响应过大"));
                return;
            }
            let end;
            while ((end = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                try {
                    const row = JSON.parse(line);
                    if (row.id !== id && row.id)
                        continue;
                    finish(row.error ? Error("Herdr 操作失败：" + (row.error.code || "unknown")) : null, row.result);
                }
                catch {
                    finish(Error("Herdr 响应格式错误"));
                }
            }
        });
    });
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const conversationId = (agent, session) => `herdr:${agent}:${Buffer.from(session.replaceAll("\\", "/").toLowerCase()).toString("base64url")}`;
exports.conversationId = conversationId;
function identity(pane) {
    const agent = String(pane.agent || "").replace(/^parked-/, "");
    const reported = pane.agent_session?.value || pane.tokens?.parked_session_id ||
        (agent === "agy" ? pane.tokens?.agy_title_session : undefined);
    const session = reported || `unreported:${pane.terminal_id}`;
    if (!agent || agent === "maki")
        return null;
    const dormant = pane.agent.startsWith("parked-") || pane.tokens?.session_parked === "true";
    const raw = pane.agent_status || "unknown";
    const base = agent === "agy" && pane.tokens?.agy_db_state === "idle" &&
        ["working", "unknown"].includes(raw) ? "idle" : raw;
    const working = !dormant && ["claude", "codex", "omp", "agy"].includes(agent) &&
        ["idle", "done", "unknown"].includes(base) && (pane.tokens?.child_running ||
        pane.tokens?.bg_running === "true" || (agent === "agy" && pane.tokens?.agy_db_state === "working"));
    return { id: (0, exports.conversationId)(agent, session), agent, sessionId: session,
        paneId: pane.pane_id, terminalId: pane.terminal_id, title: pane.label || pane.title ||
            pane.tokens?.synced_tab_title || agent,
        state: working ? "working" : base, dormant, cwd: pane.foreground_cwd || pane.cwd || "",
        // Herdr records who spawned a delegated pane; Session Graph folds such children under the parent.
        parentSessionId: String(pane.tokens?.spawned_by || ""),
        sessionKind: reported ? pane.agent_session?.kind || "id" : "unreported",
        ...(agent === "agy" && uuid.test(String(pane.tokens?.agy_title_session || "")) ?
            { transcriptSessionId: String(pane.tokens.agy_title_session) } : {}) };
}
const replySchema = z.object({
    conversationId: z.string().min(1).max(2000), paneId: z.string().min(1).max(100),
    terminalId: z.string().min(1).max(150), sessionId: z.string().min(1).max(2000),
    text: z.string().min(1).max(200000).refine(v => v.trim().length > 0 && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(v)),
    opId: z.string().min(8).max(100),
    questionIdentity: z.string().max(24000).optional(),
}).strict();
class SessionGraphAgents {
    options;
    database;
    call;
    readers = new Map();
    writes = Promise.resolve(undefined);
    inventory;
    inventoryPending;
    inventoryVersion = 0;
    constructor(config, options = {}) {
        this.options = options;
        this.call = options.call || herdrCall;
        this.database = (0, client_js_1.openDatabase)(config.stateDir);
        this.database.sqlite.exec(`CREATE TABLE IF NOT EXISTS sg_agent_replies(
      owner TEXT NOT NULL, op_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner,op_id))`);
    }
    async list() {
        if (this.inventory && Date.now() - this.inventory.observedAt < 1500)
            return structuredClone(this.inventory);
        if (!this.inventoryPending) {
            const version = this.inventoryVersion;
            const pending = this.call("pane.list").then(result => {
                if (!Array.isArray(result.panes))
                    throw Error("Herdr 会话清单无法确认");
                const inventory = { sessions: result.panes.map(identity).filter(Boolean),
                    observedAt: Date.now(), complete: true };
                if (version === this.inventoryVersion) {
                    this.inventory = inventory;
                    const live = new Set(inventory.sessions.map((s) => s.id));
                    for (const id of this.readers.keys())
                        if (!live.has(id))
                            this.readers.delete(id);
                }
                return inventory;
            }).finally(() => { if (this.inventoryPending === pending)
                this.inventoryPending = undefined; });
            this.inventoryPending = pending;
        }
        return structuredClone(await this.inventoryPending);
    }
    invalidateInventory() {
        this.inventoryVersion++;
        this.inventory = undefined;
        this.inventoryPending = undefined;
    }
    async locate(session) {
        if (session.agent === "agy") {
            const id = session.transcriptSessionId || session.sessionId;
            if (!uuid.test(id))
                return null;
            const file = node_path_1.default.join(node_os_1.default.homedir(), ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl");
            return await (0, promises_1.stat)(file).then(s => s.isFile()) ? { file, nativeId: id } : null;
        }
        if (session.sessionKind === "unreported")
            throw Error("Herdr 尚未提供此 Agent 的会话身份");
        if (session.sessionKind === "path" || /[\\/]/.test(session.sessionId)) {
            if (!/\.(jsonl|json)$/i.test(session.sessionId) || !node_path_1.default.isAbsolute(session.sessionId))
                throw Error("会话原文路径不可读取");
            const nativeId = node_path_1.default.basename(session.sessionId).match(/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i)?.[1];
            return nativeId ? { file: session.sessionId, nativeId } : null;
        }
        const nativeId = session.sessionId;
        if (["omp", "pi"].includes(session.agent) && uuid.test(nativeId)) {
            const root = session.agent === "omp" ? (process.env.OMP_CODING_AGENT_DIR || node_path_1.default.join(node_os_1.default.homedir(), ".omp", "agent"))
                : (process.env.PI_CODING_AGENT_DIR || node_path_1.default.join(node_os_1.default.homedir(), ".pi", "agent"));
            const dir = node_path_1.default.join(root, "sessions");
            for (const entry of await (0, promises_1.readdir)(dir, { withFileTypes: true }).catch(() => [])) {
                if (!entry.isDirectory())
                    continue;
                const project = node_path_1.default.join(dir, entry.name);
                const name = (await (0, promises_1.readdir)(project).catch(() => [])).find(f => f.toLowerCase().endsWith(`_${nativeId.toLowerCase()}.jsonl`));
                if (name)
                    return { file: node_path_1.default.join(project, name), nativeId };
            }
        }
        const home = process.env.CODEX_HOME || node_path_1.default.join(node_os_1.default.homedir(), ".codex");
        if (session.agent === "codex" && uuid.test(session.sessionId)) {
            const date = new Date(parseInt(session.sessionId.replaceAll("-", "").slice(0, 12), 16));
            for (const delta of [0, -1, 1]) {
                const day = new Date(date.getTime() + delta * 86400000);
                const dir = node_path_1.default.join(home, "sessions", String(day.getUTCFullYear()), String(day.getUTCMonth() + 1).padStart(2, "0"), String(day.getUTCDate()).padStart(2, "0"));
                const file = (await (0, promises_1.readdir)(dir).catch(() => [])).find(f => f.endsWith(`-${session.sessionId}.jsonl`));
                if (file)
                    return { file: node_path_1.default.join(dir, file), nativeId };
            }
        }
        if (session.agent === "claude" && uuid.test(session.sessionId)) {
            const root = node_path_1.default.join(node_os_1.default.homedir(), ".claude", "projects");
            for (const dir of await (0, promises_1.readdir)(root).catch(() => [])) {
                const file = node_path_1.default.join(root, dir, `${session.sessionId}.jsonl`);
                if (await (0, promises_1.stat)(file).then(s => s.isFile()).catch(() => false))
                    return { file, nativeId };
            }
        }
        if (session.agent === "gemini" && uuid.test(session.sessionId)) {
            const root = node_path_1.default.join(process.env.GEMINI_CLI_HOME || node_os_1.default.homedir(), ".gemini", "tmp");
            for (const project of await (0, promises_1.readdir)(root).catch(() => [])) {
                const dir = node_path_1.default.join(root, project, "chats");
                for (const name of await (0, promises_1.readdir)(dir).catch(() => [])) {
                    if (!/^session-.*\.json$/.test(name))
                        continue;
                    const file = node_path_1.default.join(dir, name);
                    const source = JSON.parse(await (0, promises_1.readFile)(file, "utf8"));
                    if (source.sessionId === session.sessionId)
                        return { file, nativeId };
                }
            }
        }
        return null;
    }
    async session(raw) {
        const input = z.object({ conversationId: z.string().max(2000), cursor: z.number().int().min(0).default(0),
            revision: z.string().max(200).optional() }).strict().parse(raw);
        const session = (await this.list()).sessions.find((s) => s.id === input.conversationId);
        if (!session)
            throw Error("原 Agent 会话已关闭或替换");
        let item = this.readers.get(session.id);
        let located;
        try {
            if (!item)
                located = await this.locate(session);
        }
        catch (error) {
            return { session, messages: [], sourceError: error.message, complete: false, cursor: 0 };
        }
        item ??= this.readers.get(session.id);
        if (!item) {
            if (!located)
                return { session, messages: [], sourceError: "找不到此会话的结构化原文", complete: false, cursor: 0 };
            const { file, nativeId } = located;
            item = { file, reader: new Transcript(file, nativeId, session.agent), chain: Promise.resolve() };
            this.readers.set(session.id, item);
        }
        const read = async () => {
            const result = await item.reader.read();
            // Do not publish the last reply of an intermediate 4 MB scan as "latest".
            if (result.more)
                return { session, messages: [], revision: result.revision,
                    cursor: 0, scanning: true, complete: false };
            // Source changes can complete an earlier message, so revisions invalidate cursors.
            const cursor = input.revision === result.revision ? input.cursor : 0;
            const messages = [];
            let end = cursor, bytes = 0;
            while (end < result.messages.length && messages.length < 100) {
                const next = result.messages[end];
                const size = Buffer.byteLength(next.text);
                if (messages.length && bytes + size > 1024 * 1024)
                    break;
                messages.push(next);
                end++;
                bytes += size;
            }
            return { session, messages, revision: result.revision, cursor: end,
                reset: cursor === 0, complete: !result.more && end === result.messages.length,
                messageIds: result.messages.map(m => m.id), verified: result.verified,
                partial: result.partial, questions: result.questions, nativeState: result.nativeState };
        };
        const next = item.chain.then(read, read).catch(() => ({
            session, messages: [], sourceError: "无法读取或验证此会话的结构化原文", complete: false, cursor: 0,
        }));
        item.chain = next.catch(() => { });
        return next;
    }
    async input(raw) {
        const id = z.object({ conversationId: z.string().max(2000) }).strict().parse(raw).conversationId;
        const session = (await this.list()).sessions.find((s) => s.id === id);
        if (!session)
            throw Error("原 Agent 会话已关闭或替换");
        const { agentInputState } = await import("./session-graph-agent-input.js");
        try {
            return { ok: true, ...await agentInputState(this.call, session) };
        }
        finally {
            this.invalidateInventory();
        }
    }
    async closeSession(raw) {
        const input = z.object({ conversationId: z.string().min(1).max(2000),
            paneId: z.string().min(1).max(100), terminalId: z.string().min(1).max(150),
            sessionId: z.string().min(1).max(2000), confirmed: z.literal(true) }).strict().parse(raw);
        const execute = async () => {
            this.invalidateInventory();
            const result = await this.call("pane.list");
            if (!Array.isArray(result.panes))
                throw Error("Herdr 未在线确认，未关闭会话");
            const pane = result.panes.find((p) => p.pane_id === input.paneId);
            if (!pane) {
                if (result.panes.some((p) => identity(p)?.id === input.conversationId))
                    throw Error("会话位置已变化，请刷新后再关闭");
                return { ok: true, closed: true, observedAt: Date.now() };
            }
            const session = identity(pane);
            if (!session || session.id !== input.conversationId || session.sessionId !== input.sessionId ||
                session.terminalId !== input.terminalId)
                throw Error("会话身份已变化，未关闭其他任务");
            if (!pane.tab_id || result.panes.filter((p) => p.tab_id === pane.tab_id).length !== 1)
                throw Error("此标签含其他窗口，请在 Herdr 单独关闭目标会话");
            const currentPane = (await this.call("pane.get", { pane_id: input.paneId })).pane || {};
            const current = identity(currentPane);
            if (!current || current.id !== session.id || current.terminalId !== session.terminalId)
                throw Error("会话身份已变化，未关闭其他任务");
            if (currentPane.tab_id !== pane.tab_id)
                throw Error("会话位置已变化，请刷新后再关闭");
            try {
                await this.call("tab.close", { tab_id: pane.tab_id });
            }
            finally {
                this.invalidateInventory();
            }
            const after = await this.list();
            if (after.sessions.some((s) => s.id === input.conversationId))
                throw Error("会话仍打开，未确认关闭");
            return { ok: true, closed: true, observedAt: after.observedAt };
        };
        const next = this.writes.then(execute, execute);
        this.writes = next.catch(() => { });
        return next;
    }
    async reply(owner, raw) {
        const input = replySchema.parse(raw);
        const execute = async () => {
            const previous = this.database.sqlite.prepare("SELECT data FROM sg_agent_replies WHERE owner=? AND op_id=?")
                .get(owner, input.opId);
            if (previous) {
                const saved = JSON.parse(previous.data);
                if (JSON.stringify(saved.input) !== JSON.stringify(input))
                    throw Error("发送标识对应的内容已变化");
                if (saved.status !== "sent")
                    throw Error("原发送结果未确认，请在原会话核对；不会自动重发");
                return { ok: true, status: "sent", reused: true };
            }
            const unresolved = this.database.sqlite.prepare("SELECT data FROM sg_agent_replies WHERE owner=?")
                .all(owner).map(row => JSON.parse(row.data)).find(row => row.input.conversationId === input.conversationId && ["intent", "unknown"].includes(row.status));
            if (unresolved)
                throw Error("上次发送结果未确认，请先核对原会话；不会重复发送");
            let session;
            const verify = async () => {
                const result = await this.call("pane.get", { pane_id: input.paneId });
                session = identity(result.pane || {});
                if (!session || session.id !== input.conversationId || session.sessionId !== input.sessionId ||
                    session.terminalId !== input.terminalId)
                    throw Error("Agent 会话已变化，未发送");
            };
            await verify();
            if (!session)
                throw Error("Agent 会话已关闭");
            if (session.dormant)
                throw Error("Agent 已休眠，请先在 Herdr 唤醒原会话");
            if (session.state === "working")
                throw Error("Agent 仍在运行，请等待本轮结束后回复");
            const save = (status) => this.database.sqlite.prepare("INSERT OR REPLACE INTO sg_agent_replies VALUES(?,?,?)")
                .run(owner, input.opId, JSON.stringify({ input, status, at: Date.now() }));
            save("intent");
            let attempted = false;
            try {
                const send = this.options.input || (await import("./session-graph-agent-input.js")).sendAgentInput;
                await send(this.call, session, input, verify, () => { attempted = true; });
                save("sent");
                return { ok: true, status: "sent" };
            }
            catch (error) {
                save(attempted ? "unknown" : "rejected");
                if (!attempted)
                    throw error;
                throw Error("发送结果未确认，请在原会话核对；不会自动重发");
            }
            finally {
                this.invalidateInventory();
            }
        };
        const next = this.writes.then(execute, execute);
        this.writes = next.catch(() => { });
        return next;
    }
    async resolveReply(owner, raw) {
        const input = z.object({ conversationId: z.string().max(2000), opId: z.string().min(8).max(100),
            checkedOriginal: z.literal(true) }).strict().parse(raw);
        const execute = async () => {
            const row = this.database.sqlite.prepare("SELECT data FROM sg_agent_replies WHERE owner=? AND op_id=?")
                .get(owner, input.opId);
            if (!row)
                return { ok: true };
            const saved = JSON.parse(row.data);
            if (saved.input.conversationId !== input.conversationId)
                throw Error("原发送会话不匹配");
            if (["unknown", "intent"].includes(saved.status)) {
                saved.status = "checked";
                saved.checkedAt = Date.now();
                this.database.sqlite.prepare("UPDATE sg_agent_replies SET data=? WHERE owner=? AND op_id=?")
                    .run(JSON.stringify(saved), owner, input.opId);
            }
            return { ok: true };
        };
        const next = this.writes.then(execute, execute);
        this.writes = next.catch(() => { });
        return next;
    }
    async close() { await this.writes; this.database.close(); }
}
exports.SessionGraphAgents = SessionGraphAgents;
