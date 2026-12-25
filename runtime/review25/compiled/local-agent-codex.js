import { homedir, hostname } from "node:os";
import { createHash } from "node:crypto";
import { setTimeout as settle } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { AgentProviderExecutionError, AgentProviderProtocolError, AgentProviderUnavailableError, captureAgentProviderResult, } from "./local-agent-errors.js";
import { removeDevspaceNodeModulesBinFromPath } from "./local-agent-path.js";
import { parseCodexUsage } from "./agent-usage.js";
import { summarizeCodexFailure, summarizeCodexControlFailure } from "./codex-failure-summary.js";
import { quotaPreflight } from "./codex-quota-preflight.js";
import { codexActivity } from "./agent-progress.js";
import { ensureDesktopProject } from "./codex-projects.js";
import { terminateProcessTree } from "./process-platform.js";
export function codexCommandEnvironment(env = process.env) {
    const next = { ...env };
    delete next.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
    if (env.CODEX_COMMAND)
        return next;
    if (next.PATH)
        next.PATH = removeDevspaceNodeModulesBinFromPath(next.PATH);
    return next;
}
export function resolveCodexCommand(env = process.env) {
    const command = env.CODEX_COMMAND ?? "codex";
    const probeEnv = codexCommandEnvironment(env);
    for (const candidate of commandCandidates(command, probeEnv)) {
        const result = spawnSync(candidate, ["--version"], {
            encoding: "utf8",
            env: probeEnv,
            windowsHide: true,
            timeout: 5_000,
            shell: usesWindowsCommandShell(candidate),
        });
        const code = result.error && "code" in result.error ? result.error.code : undefined;
        if (code === "ENOENT")
            continue;
        if (result.error || result.status !== 0)
            continue;
        return { executable: candidate, version: parseCodexVersion(result.stdout) };
    }
    return undefined;
}
export function isCodexAppServerSupported(command, env = process.env) {
    const result = spawnSync(command, ["app-server", "--help"], {
        encoding: "utf8",
        env: codexCommandEnvironment(env),
        windowsHide: true,
        timeout: 5_000,
        shell: usesWindowsCommandShell(command),
    });
    return result.error === undefined && result.status === 0;
}
export function parseCodexVersion(output) {
    const match = output?.trim().match(/v?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/);
    return match?.[1];
}
const CONTROL_METHODS = new Set(["account/read", "account/rateLimits/read", "thread/read", "thread/list", "thread/loaded/list",
    "thread/name/set", "thread/archive", "thread/unarchive"]);
export function codexInstanceIdentity(command, env, accountResult) {
    const account = asRecord(asRecord(accountResult)?.account);
    const accountKey = account?.type === "chatgpt" && typeof account.email === "string" ? account.email.trim().toLowerCase()
        : typeof account?.id === "string" ? account.id : undefined;
    const home = resolve(env.CODEX_HOME ?? join(homedir(), ".codex"));
    const identity = createHash("sha256").update(JSON.stringify([hostname(), home, resolve(command), account?.type ?? "unknown", accountKey ?? "unverified"])).digest("hex");
    return { instanceId: `codex_${identity}`, identityVerified: Boolean(accountKey) };
}
export class CodexAppServerRuntime {
    options;
    provider = "codex";
    child;
    rpc;
    alive = true;
    closePromise;
    identityPromise;
    constructor(options) {
        this.options = options;
        this.child = spawn(options.command, ["app-server"], {
            env: options.env,
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsHide: true,
            shell: usesWindowsCommandShell(options.command),
        });
        this.rpc = new CodexAppServerRpc(this.child, options.version);
        this.child.once("exit", (code, signal) => {
            this.alive = false;
            this.rpc.fail(new Error(`codex app-server exited with ${signal ? `signal ${signal}` : `code ${code ?? 1}`}.`));
        });
        this.child.once("error", (error) => {
            this.alive = false;
            this.rpc.fail(error);
        });
    }
    async initialize() {
        await this.rpc.request("initialize", {
            clientInfo: { name: "devspace", title: "DevSpace", version: "1.0.7" },
            capabilities: {},
        });
        this.rpc.notify("initialized");
    }
    /** Metadata/lifecycle RPC only. Never exposes arbitrary methods or starts inference. */
    async control(method, params) {
        if (!CONTROL_METHODS.has(method))
            throw new Error("Unsupported Codex lifecycle operation.");
        return this.rpc.request(method, params);
    }
    identity(refresh = false) {
        if (refresh)
            this.identityPromise = undefined;
        this.identityPromise ??= this.rpc.request("account/read", { refreshToken: false })
            .then((account) => codexInstanceIdentity(this.options.command, this.options.env, account))
            .catch(() => codexInstanceIdentity(this.options.command, this.options.env, null));
        return this.identityPromise;
    }
    async run(input, callbacks) {
        return captureAgentProviderResult({
            provider: this.provider,
            operation: "run",
            run: async () => {
                if (!this.isAlive()) {
                    throw new AgentProviderUnavailableError({
                        code: "PROVIDER_UNAVAILABLE",
                        provider: this.provider,
                        operation: "run",
                        retryable: true,
                        message: "Codex app-server is not running.",
                    });
                }
                let quota;
                try {
                    // Optional compatibility metadata must not add a full lifecycle RPC
                    // timeout to every turn when an older peer does not answer it.
                    quota = quotaPreflight(await this.rpc.request("account/rateLimits/read", {}, 5_000));
                }
                catch {
                    // Older/API-key providers may not expose ChatGPT quota metadata.
                    // Missing metadata is not zero quota and does not invent a restriction.
                }
                if (quota?.blockedByProvider) {
                    throw new AgentProviderUnavailableError({
                        code: "PROVIDER_UNAVAILABLE", provider: "codex", operation: "quota_preflight", retryable: false,
                        message: JSON.stringify({ category: "usage_or_rate_limit", ...quota,
                            nextAction: "check_provider_limits_before_resuming_original_thread" }),
                    });
                }
                let threadConfig = {};
                const register = async (threadIds) => {
                    const receipt = await this.options.registerProject?.([input.workspaceRoot], threadIds, this.options.env);
                    if (receipt?.status === "partial")
                        throw new AgentProviderUnavailableError({
                            code: "PROVIDER_UNAVAILABLE", provider: "codex", operation: "register_project", retryable: false,
                            message: JSON.stringify(receipt),
                        });
                };
                // Registration failure is a control-plane partial result, never a reason to launch/retry inference.
                await register(input.providerSessionId ? [input.providerSessionId] : []);
                let developerInstructions;
                if (input.analysisOnly || input.profileInstructions) {
                    // Pure configuration RPC: no model request and no global config mutation.
                    const settings = await this.rpc.request("config/read", { cwd: input.workspaceRoot, includeLayers: true });
                    const effective = asRecord(asRecord(settings)?.config);
                    if (!effective)
                        throw new Error("Cannot verify effective Codex configuration; refusing to start a paid turn.");
                    if (input.analysisOnly)
                        threadConfig = restrictedAnalysisConfig(settings);
                    if (input.profileInstructions)
                        developerInstructions = [
                            typeof effective.developer_instructions === "string" ? effective.developer_instructions : undefined,
                            input.profileInstructions,
                        ].filter(Boolean).join("\n\n");
                }
                const threadResponse = await this.rpc.request(input.providerSessionId ? "thread/resume" : "thread/start", { ...threadParams(input), config: { "features.multi_agent": false, "features.multi_agent_v2": false, ...threadConfig },
                    ...(developerInstructions ? { developerInstructions } : {}) });
                if (input.analysisOnly) {
                    const opened = asRecord(threadResponse);
                    const sandbox = asRecord(opened?.sandbox);
                    if (opened?.approvalPolicy !== "never" || sandbox?.type !== "readOnly" || sandbox.networkAccess === true) {
                        throw new Error("Codex did not confirm the required offline read-only sandbox; no analysis turn started.");
                    }
                }
                const threadId = readString(asRecord(threadResponse)?.thread, "id");
                if (!threadId) {
                    throw new AgentProviderProtocolError({
                        code: "PROVIDER_PROTOCOL_ERROR",
                        provider: this.provider,
                        operation: "open_thread",
                        retryable: false,
                        cause: threadResponse,
                        message: "Codex app-server did not return a thread id.",
                    });
                }
                await callbacks?.onSessionId?.(threadId);
                if (callbacks?.onThreadInfo) {
                    const identity = await this.identity(true);
                    let priorTurnIds = input.providerSessionId ? null : [];
                    let priorTurnsClosed = !input.providerSessionId;
                    if (input.providerSessionId) {
                        try {
                            const result = asRecord(await this.control("thread/read", { threadId, includeTurns: true }));
                            const thread = asRecord(result?.thread);
                            const turns = Array.isArray(thread?.turns) ? thread.turns.map(asRecord) : null;
                            if (turns && turns.every((turn) => typeof turn?.id === "string")) {
                                priorTurnIds = turns.map((turn) => turn.id);
                                priorTurnsClosed = turns.every((turn) => ["completed", "failed", "interrupted"].includes(String(turn?.status)));
                            }
                        }
                        catch { /* A missing boundary is reported as unknown, not billed to this task. */ }
                    }
                    await callbacks.onThreadInfo({ ...identity, threadId, createdHere: !input.providerSessionId,
                        priorTurnIds, priorTurnsClosed, title: input.sessionLabel });
                }
                if (!input.providerSessionId && input.sessionLabel) {
                    try {
                        await this.control("thread/name/set", { threadId, name: input.sessionLabel });
                        callbacks?.onNameResult?.(true);
                    }
                    catch {
                        callbacks?.onNameResult?.(false);
                    }
                }
                await register([threadId]);
                await callbacks?.onRequest?.();
                const completed = await this.rpc.runTurn(threadId, turnParams(input, threadId), (value) => {
                    const usage = parseCodexUsage(value);
                    if (!usage || usage.threadId !== threadId)
                        return;
                    // Telemetry failure must not cause paid work to be retried or crash the protocol loop.
                    try {
                        callbacks?.onUsage?.({ ...usage, newThread: !input.providerSessionId, providerVersion: this.options.version });
                    }
                    catch { /* Missing telemetry remains unknown; it is never synthesized as zero. */ }
                }, callbacks?.onTurnStarted, (activity) => {
                    try {
                        callbacks?.onActivity?.(activity);
                    }
                    catch { /* Progress cannot fail or replay paid work. */ }
                });
                callbacks?.onProviderFinished?.();
                const parsed = parseCompletedTurn(completed.event.params, completed.items);
                if (parsed.failure) {
                    const failure = summarizeCodexFailure(completed.event.params);
                    throw new AgentProviderExecutionError({
                        code: "PROVIDER_EXECUTION_ERROR",
                        provider: this.provider,
                        operation: "run",
                        retryable: failure.retryable,
                        cause: completed.event.params,
                        message: failure.message,
                    });
                }
                if (!parsed.finalResponse.trim()) {
                    throw new AgentProviderProtocolError({
                        code: "PROVIDER_PROTOCOL_ERROR",
                        provider: this.provider,
                        operation: "run",
                        retryable: false,
                        cause: completed.event.params,
                        message: "Codex did not return a final assistant response.",
                    });
                }
                return {
                    provider: this.provider,
                    providerSessionId: threadId,
                    finalResponse: parsed.finalResponse.trim(),
                    items: parsed.items,
                };
            },
        });
    }
    async releaseSession(providerSessionId) {
        if (!this.alive)
            return;
        try {
            await this.rpc.request("thread/unsubscribe", { threadId: providerSessionId });
        }
        catch {
            // Unsubscribe is an optimization; persisted thread identity remains valid.
        }
    }
    isAlive() {
        return this.alive && !this.child.killed && this.child.exitCode === null;
    }
    async close() {
        if (this.closePromise)
            return this.closePromise;
        this.closePromise = (async () => {
            this.alive = false;
            this.rpc.fail(new Error("codex app-server closed."));
            if (!this.child.stdin.destroyed)
                this.child.stdin.end();
            if (this.child.exitCode === null) {
                terminateProcessTree(this.child, "SIGTERM", process.platform !== "win32");
                if (!await waitForProcessExit(this.child, 1_000)) {
                    terminateProcessTree(this.child, "SIGKILL", process.platform !== "win32");
                }
            }
        })();
        return this.closePromise;
    }
}
async function waitForProcessExit(child, timeoutMs) {
    if (child.exitCode !== null)
        return true;
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            child.removeListener("exit", onExit);
            resolve(false);
        }, timeoutMs);
        timer.unref();
        const onExit = () => {
            clearTimeout(timer);
            resolve(true);
        };
        child.once("exit", onExit);
    });
}
export class CodexLocalAgentDriver {
    env;
    commandResolver;
    readOnlyConcurrency = true;
    persistentProfileInstructions = true;
    reportsWorkLifecycle = true;
    provider = "codex";
    idleTimeoutMs = 5 * 60_000;
    commandResolved = false;
    resolvedCommand;
    constructor(env = process.env, commandResolver = resolveCodexCommand) {
        this.env = env;
        this.commandResolver = commandResolver;
    }
    runtimeKey(_context) {
        const command = this.resolveCommand();
        const executable = command?.executable ?? this.env.CODEX_COMMAND ?? "codex";
        const codexHome = resolve(this.env.CODEX_HOME ?? join(homedir(), ".codex"));
        return `codex:${executable}:${codexHome}`;
    }
    async createRuntime(_context) {
        return captureAgentProviderResult({
            provider: this.provider,
            operation: "create_runtime",
            run: async () => {
                const command = this.resolveCommand();
                if (!command) {
                    throw new AgentProviderUnavailableError({
                        code: "PROVIDER_UNAVAILABLE",
                        provider: this.provider,
                        operation: "create_runtime",
                        retryable: false,
                        message: "Codex executable was not found.",
                    });
                }
                if (!isCodexAppServerSupported(command.executable, this.env)) {
                    throw new AgentProviderUnavailableError({
                        code: "PROVIDER_UNAVAILABLE",
                        provider: this.provider,
                        operation: "create_runtime",
                        retryable: false,
                        message: "Installed Codex does not support app-server.",
                    });
                }
                const runtime = new CodexAppServerRuntime({
                    command: command.executable,
                    env: codexCommandEnvironment(this.env),
                    version: command.version,
                    registerProject: ensureDesktopProject,
                });
                try {
                    await runtime.initialize();
                    return runtime;
                }
                catch (cause) {
                    await runtime.close();
                    throw new AgentProviderProtocolError({
                        code: "PROVIDER_PROTOCOL_ERROR",
                        provider: this.provider,
                        operation: "create_runtime",
                        retryable: true,
                        cause: codexAppServerError(errorMessage(cause), command.version),
                        message: "Codex app-server initialization failed.",
                    });
                }
            },
        });
    }
    resolveCommand() {
        if (!this.commandResolved) {
            this.resolvedCommand = this.commandResolver(this.env);
            this.commandResolved = true;
        }
        return this.resolvedCommand;
    }
}
const MAX_TURN_ITEMS = 10_000;
const MAX_STDERR_BYTES = 32 * 1024;
class CodexAppServerRpc {
    child;
    version;
    pending = new Map();
    turns = new Map();
    recentUsage = new Map();
    nextId = 1;
    fatalError;
    buffer = "";
    stderr = "";
    constructor(child, version) {
        this.child = child;
        this.version = version;
        createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => this.handleLine(line));
        child.stdin.on("error", (error) => this.fail(error));
        child.stderr.on("data", (chunk) => {
            this.stderr = appendTail(this.stderr, chunk.toString("utf8"), MAX_STDERR_BYTES);
        });
    }
    request(method, params, timeoutMs = 30_000) {
        if (this.fatalError)
            return Promise.reject(this.fatalError);
        const id = String(this.nextId++);
        return new Promise((resolve, reject) => {
            const rejectControl = (cause) => {
                const detail = summarizeCodexControlFailure(method, cause);
                reject(new AgentProviderProtocolError({ code: "PROVIDER_PROTOCOL_ERROR", provider: "codex",
                    operation: detail.stage, retryable: detail.retryable, cause, message: detail.message }));
            };
            const timer = setTimeout(() => {
                if (this.pending.delete(id))
                    rejectControl(new Error(`Codex RPC timed out: ${method}. Reconcile before replaying a lifecycle operation.`));
            }, timeoutMs);
            timer.unref();
            this.pending.set(id, {
                resolve: (value) => { clearTimeout(timer); resolve(value); },
                reject: (error) => { clearTimeout(timer); rejectControl(error); },
            });
            this.write({ id, method, ...(params === undefined ? {} : { params }) });
        });
    }
    notify(method, params) {
        this.write({ method, ...(params === undefined ? {} : { params }) });
    }
    async runTurn(threadId, params, onUsage, onTurnStarted, onActivity) {
        if (this.fatalError)
            throw this.fatalError;
        if (this.turns.has(threadId))
            throw new Error(`Codex thread ${threadId} already has an active turn.`);
        let resolveTurn;
        let rejectTurn;
        const completion = new Promise((resolve, reject) => {
            resolveTurn = resolve;
            rejectTurn = reject;
        });
        const turn = {
            threadId,
            items: [],
            pendingUsage: [],
            pendingActivity: [],
            onUsage,
            onActivity,
            resolve: resolveTurn,
            reject: rejectTurn,
        };
        this.turns.set(threadId, turn);
        try {
            const response = await this.request("turn/start", params);
            turn.turnId = readString(asRecord(response)?.turn, "id");
            if (turn.turnId)
                await onTurnStarted?.(turn.turnId);
            for (const pending of turn.pendingActivity) {
                if (turn.turnId && turnMatchesEvent(turn, pending.event))
                    turn.onActivity?.(pending.activity);
            }
            turn.pendingActivity = [];
            for (const usage of turn.pendingUsage) {
                if (turn.turnId && asRecord(usage)?.turnId === turn.turnId)
                    turn.onUsage?.(usage);
            }
            turn.pendingUsage = [];
            const result = turn.completed ? { event: turn.completed, items: turn.items } : await completion;
            // Bounded grace for final usage notifications delivered immediately after completion.
            if (onUsage)
                await settle(150);
            return result;
        }
        finally {
            if (turn.turnId && turn.onUsage) {
                this.recentUsage.set(`${threadId}:${turn.turnId}`, { callback: turn.onUsage, expires: Date.now() + 60_000 });
                for (const [key, handler] of this.recentUsage)
                    if (handler.expires <= Date.now() || this.recentUsage.size > 128)
                        this.recentUsage.delete(key);
            }
            if (this.turns.get(threadId) === turn)
                this.turns.delete(threadId);
        }
    }
    fail(error) {
        if (this.fatalError)
            return;
        this.fatalError = new Error(`${error.message}${this.stderr.trim() ? `\n${this.stderr.trim()}` : ""}${this.version ? `\ncodex version: ${this.version}` : ""}`);
        for (const pending of this.pending.values())
            pending.reject(this.fatalError);
        for (const turn of this.turns.values())
            turn.reject(this.fatalError);
        this.pending.clear();
        this.turns.clear();
        this.recentUsage.clear();
    }
    write(message) {
        if (this.fatalError)
            throw this.fatalError;
        this.child.stdin.write(`${JSON.stringify(message)}\n`);
    }
    handleLine(line) {
        this.buffer += line;
        const trimmed = this.buffer.trim();
        this.buffer = "";
        if (!trimmed)
            return;
        let message;
        try {
            message = JSON.parse(trimmed);
        }
        catch {
            this.fail(new Error("codex app-server emitted malformed JSON."));
            return;
        }
        const id = typeof message.id === "string" || typeof message.id === "number" ? String(message.id) : undefined;
        const method = typeof message.method === "string" ? message.method : undefined;
        if (id && !method) {
            const pending = this.pending.get(id);
            if (!pending)
                return;
            this.pending.delete(id);
            if (message.error !== undefined) {
                const error = new Error(protocolErrorText(message.error));
                const code = asRecord(message.error)?.code;
                if (Number.isSafeInteger(code))
                    Object.assign(error, { code });
                pending.reject(error);
            }
            else
                pending.resolve(message.result);
            return;
        }
        if (id && method) {
            this.write({ id: message.id, error: { code: -32601, message: `Unsupported app-server request: ${method}` } });
            return;
        }
        if (!method)
            return;
        const event = { method, params: message.params };
        const usageParams = asRecord(event.params);
        if (method === "thread/tokenUsage/updated" && typeof usageParams?.threadId === "string" && typeof usageParams.turnId === "string") {
            const previous = this.recentUsage.get(`${usageParams.threadId}:${usageParams.turnId}`);
            if (previous && previous.expires > Date.now()) {
                previous.callback(event.params);
                return;
            }
        }
        const turn = this.findTurn(event);
        if (!turn)
            return;
        const params = asRecord(event.params);
        const activity = codexActivity(event.method, event.params);
        if (activity) {
            if (!turn.turnId) {
                turn.pendingActivity.push({ event: { method: event.method, params: {
                            threadId: params?.threadId, turnId: params?.turnId,
                        } }, activity });
                if (turn.pendingActivity.length > 32)
                    turn.pendingActivity.shift();
            }
            else if (turnMatchesEvent(turn, event))
                turn.onActivity?.(activity);
        }
        if (event.method === "thread/tokenUsage/updated") {
            if (!turn.turnId) {
                turn.pendingUsage.push(event.params);
                if (turn.pendingUsage.length > 32)
                    turn.pendingUsage.shift();
            }
            else if (params?.turnId === turn.turnId)
                turn.onUsage?.(event.params);
            return;
        }
        if (params?.item !== undefined) {
            turn.items.push(params.item);
            if (turn.items.length > MAX_TURN_ITEMS)
                turn.items.shift();
        }
        if (event.method !== "turn/completed" || !turnMatchesEvent(turn, event))
            return;
        turn.completed = event;
        turn.resolve({ event, items: turn.items.slice() });
    }
    findTurn(event) {
        const params = asRecord(event.params);
        const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
        const turnId = typeof params?.turnId === "string"
            ? params.turnId
            : readString(asRecord(params?.turn), "id");
        if (threadId)
            return this.turns.get(threadId);
        if (!turnId)
            return undefined;
        return Array.from(this.turns.values()).find((turn) => turn.turnId === turnId);
    }
}
/** Thread-local restrictions; never edit the user's config or expose its credential values. */
export function restrictedAnalysisConfig(settings) {
    const root = asRecord(settings);
    const effective = asRecord(root?.config);
    if (!effective)
        throw new Error("Effective configuration is unavailable for read-only analysis.");
    const result = {
        "features.multi_agent": false, "features.multi_agent_v2": false,
        "features.apps": false, "features.plugins": false,
        "features.remote_plugin": false, "web_search": "disabled",
        "apps._default.enabled": false,
    };
    const configs = [effective, ...(Array.isArray(root?.layers) ? root.layers.map((layer) => asRecord(asRecord(layer)?.config)) : [])];
    for (const config of configs) {
        if (!config)
            continue;
        for (const table of ["mcp_servers", "apps", "plugins"]) {
            // Effective-config responses encode some absent optional tables as null.
            if (config[table] === undefined || config[table] === null)
                continue;
            const entries = asRecord(config[table]);
            if (!entries)
                throw new Error("Cannot safely interpret external tools configuration for shared analysis.");
            for (const name of Object.keys(entries)) {
                // Fail closed rather than invent dotted-key quoting unsupported by an installed provider.
                // Unicode server names and plugin@market identities are literal path segments.
                // Dots/quotes remain rejected: dotted override parsers differ across Codex versions.
                if (!/^[\p{L}\p{N}_@:/-]{1,256}$/u.test(name))
                    throw new Error("External tool identifier needs an explicitly supported read-only adapter.");
                result[`${table}.${name}.enabled`] = false;
            }
        }
    }
    return result;
}
function threadParams(input) {
    return {
        ...(input.providerSessionId ? { threadId: input.providerSessionId } : {}),
        cwd: input.workspaceRoot,
        approvalPolicy: "never",
        sandbox: sandboxFor(input.writeMode),
        // The host owns delegation. A single managed turn must not silently fan out
        // into additional paid contexts outside DevSpace's admission accounting.
        config: { "features.multi_agent": false },
        ...(input.model ? { model: input.model } : {}),
    };
}
function turnParams(input, threadId) {
    return {
        threadId,
        input: [{ type: "text", text: input.prompt }],
        approvalPolicy: "never",
        sandboxPolicy: input.analysisOnly ? { type: "readOnly", networkAccess: false } : sandboxPolicyFor(input.writeMode),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
    };
}
export function sandboxFor(writeMode) {
    switch (writeMode) {
        case "allowed": return "workspace-write";
        case "full_access": return "danger-full-access";
        case "read_only":
        case undefined: return "read-only";
    }
}
function sandboxPolicyFor(writeMode) {
    switch (writeMode) {
        case "allowed": return { type: "workspaceWrite" };
        case "full_access": return { type: "dangerFullAccess" };
        case "read_only":
        case undefined: return { type: "readOnly" };
    }
}
function parseCompletedTurn(params, items) {
    const turn = asRecord(asRecord(params)?.turn);
    const completedItems = (Array.isArray(turn?.items) ? turn.items : items).slice(-MAX_TURN_ITEMS);
    let finalResponse = "";
    for (const item of completedItems) {
        const record = asRecord(item);
        if (!record)
            continue;
        const type = record.type;
        if ((type === "agentMessage" || type === "agent_message") && typeof record.text === "string") {
            finalResponse = record.text;
        }
    }
    const status = turn?.status;
    const error = asRecord(turn?.error);
    const failure = status === "failed"
        ? directString(error?.message) ?? "Codex turn failed."
        : undefined;
    return { finalResponse, items: completedItems, failure };
}
export function codexAppServerError(message, version, stderr) {
    return new Error([
        message,
        version ? `codex version: ${version}` : undefined,
        stderr?.trim() ? `stderr:\n${stderr.trim()}` : undefined,
    ].filter(Boolean).join("\n"));
}
function commandCandidates(command, env) {
    if (command.includes("/") || command.includes("\\") || /\.(?:cmd|bat|exe|com)$/i.test(command))
        return [command];
    const path = env.PATH;
    if (!path)
        return [command];
    const extensions = process.platform === "win32"
        ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
        : [""];
    return path.split(delimiter)
        .filter(Boolean)
        .flatMap((directory) => extensions.map((extension) => resolve(directory, `${command}${extension}`)));
}
function usesWindowsCommandShell(command) {
    return process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
}
function turnMatchesEvent(turn, event) {
    const params = asRecord(event.params);
    const eventThreadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    const eventTurnId = typeof params?.turnId === "string"
        ? params.turnId
        : readString(asRecord(params?.turn), "id");
    if (eventThreadId && eventThreadId !== turn.threadId)
        return false;
    if (turn.turnId && eventTurnId && turn.turnId !== eventTurnId)
        return false;
    return eventThreadId === turn.threadId || Boolean(turn.turnId && eventTurnId === turn.turnId);
}
function asRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value
        : undefined;
}
function readString(value, key) {
    const result = asRecord(value)?.[key];
    return typeof result === "string" ? result : undefined;
}
function directString(value) {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function protocolErrorText(value) {
    const record = asRecord(value);
    if (!record)
        return String(value);
    const message = directString(record.message);
    const code = record.code;
    return message ? `codex app-server${code === undefined ? "" : ` ${String(code)}`}: ${message}` : String(value);
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function appendTail(value, chunk, maxBytes) {
    const next = value + chunk;
    if (Buffer.byteLength(next, "utf8") <= maxBytes)
        return next;
    const bytes = Buffer.from(next, "utf8");
    return bytes.subarray(bytes.length - maxBytes).toString("utf8");
}
