import { resolve } from "node:path";
import { ExecutionCoordinator, ExecutionConflictError, canonicalExecutionRoot } from "./execution-coordinator.js";
import { setTimeout as delay } from "node:timers/promises";
import { contextPrompt, validateContextShape, verifyHostContext } from "./workspace-context.js";
import { createHash, randomUUID } from "node:crypto";
import { WorkLedger } from "./work-ledger.js";
import { Result } from "better-result";
import { AgentConflictError, AgentScopeError, AgentStoreError, AgentTargetError, isLocalAgentError, isProgrammerDefect, } from "./local-agent-errors.js";
import { isLocalAgentProvider, } from "./local-agent-profiles.js";
import { resolveLocalAgentTarget, } from "./local-agent-targets.js";
import { assertAllowedPath } from "./roots.js";
import { isSubagentProviderEnabled, } from "./local-agent-config.js";
/**
 * Owns one durable DevSpace agent's turn lifecycle. Provider runtimes remain
 * below this seam; this class only translates records into provider inputs and
 * persists the result.
 */
export class LocalAgentManager {
    store;
    drivers = new Map();
    pool;
    loadProfiles;
    agentDir;
    allowedRoots;
    logger;
    subagents;
    activeTurns = new Map();
    queuedTurns = new Map();
    execution;
    ledger;
    accepting = true;
    closePromise;
    constructor(options) {
        this.store = options.store;
        this.execution = new ExecutionCoordinator(options.store.stateDir);
        this.ledger = new WorkLedger(options.store.stateDir);
        for (const driver of options.drivers)
            this.drivers.set(driver.provider, driver);
        this.pool = options.pool;
        this.loadProfiles = options.loadProfiles;
        this.agentDir = options.agentDir;
        this.allowedRoots = options.allowedRoots;
        this.logger = options.logger;
        this.subagents = options.subagents;
    }
    reconcileActiveRuns(message) {
        try {
            this.ledger.reconcileInterruptedExecutions();
        }
        catch (error) {
            return Result.err(new AgentStoreError("reconcile_work_ledger", error));
        }
        return this.store.reconcileActiveRunsResult(message);
    }
    async start(input) {
        const manager = this;
        return Result.gen(async function* () {
            yield* manager.acceptingResult("start");
            const workspaceRoot = yield* manager.authorizeWorkspace(input.workspaceRoot, input.workspaceId, "start");
            const profiles = yield* Result.await(manager.loadProfilesResult(workspaceRoot, input.target));
            const target = resolveLocalAgentTarget(input.target, profiles, input.model, input.effort, manager.subagents.providers);
            if (!target) {
                return Result.err(new AgentTargetError({
                    code: "UNKNOWN_TARGET",
                    target: input.target,
                    retryable: false,
                    message: `Unknown subagent profile or provider: ${input.target}.`,
                }));
            }
            if (target.kind === "profile" && target.profile.disabled) {
                return Result.err(new AgentTargetError({
                    code: "PROVIDER_DISABLED",
                    target: target.name,
                    provider: target.provider,
                    retryable: false,
                    message: `Subagent profile is disabled: ${target.name}.`,
                }));
            }
            yield* manager.providerEnabledResult(target.provider, target.name, "start");
            yield* manager.driverResult(target.provider, "start");
            try {
                validateContextShape(input.context);
                for (const key of [input.workItemId, input.contextKey]) {
                    if (key !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(key))
                        throw new Error("Invalid context/work item key.");
                }
                if (input.contextKey && !input.workItemId)
                    throw new Error("Context affinity requires a workItemId.");
            }
            catch (error) {
                return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: input.target,
                    retryable: false, message: error instanceof Error ? error.message : "Invalid host context." }));
            }
            if (input.taskKey !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.taskKey)) {
                return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: input.target,
                    retryable: false, message: "Invalid task key." }));
            }
            const task = input.taskKey ? { key: input.taskKey, canonicalRoot: canonicalExecutionRoot(workspaceRoot),
                hash: createHash("sha256").update(JSON.stringify([input.prompt, input.target, input.writeMode, input.model, input.effort,
                    input.context, input.contextKey, input.workItemId, input.freshContext, input.resources, input.workRunId])).digest("hex") } : undefined;
            const provider = manager.subagents.providers.find((entry) => entry.id === target.provider);
            const mode = input.writeMode ?? provider?.writeMode ?? "allowed";
            const readDefaults = mode === "read_only" ? provider?.readOnlyDefaults : undefined;
            const signature = createHash("sha256").update(JSON.stringify([target.provider,
                input.model ?? readDefaults?.model ?? target.model, input.effort ?? readDefaults?.effort ?? target.effort,
                mode, target.kind === "profile" ? target.profile.body : "", "host-first-v1"])).digest("hex");
            const created = yield* manager.store.createTaskResult({
                workspaceId: input.workspaceId,
                workspaceRoot,
                profileName: target.name,
                provider: target.provider,
                model: target.model,
                effort: target.effort,
                contextKey: input.contextKey,
                contextSignature: signature,
                workItemId: input.workItemId,
            }, task, !input.freshContext);
            const record = created.record;
            if (created.reused) {
                yield* manager.agentWorkspaceResult(record, { workspaceId: input.workspaceId, workspaceRoot }, "start");
                return Result.ok(record);
            }
            const started = manager.begin(record, input.prompt, {
                model: input.model,
                effort: input.effort,
                writeMode: input.writeMode,
                context: input.context,
                resources: input.resources,
                workRunId: input.workRunId,
            }, input.workspaceId, target);
            if (started.isErr())
                manager.store.updateResult(record.id, {
                    status: "stopped", error: started.error.message,
                    errorCode: started.error.code, errorRetryable: started.error.retryable,
                });
            return started;
        });
    }
    async continue(agentId, prompt, overrides = {}, scope) {
        const manager = this;
        return Result.gen(async function* () {
            yield* manager.acceptingResult("continue", agentId);
            const record = yield* manager.store.getByIdResult(agentId);
            if (!record)
                return Result.err(agentNotFound(agentId));
            yield* manager.agentWorkspaceResult(record, scope, "continue");
            const profiles = yield* Result.await(manager.loadProfilesResult(record.workspaceRoot, record.profileName));
            yield* manager.profileForRecordResult(record, profiles);
            yield* manager.providerEnabledResult(record.provider, record.profileName, "continue");
            yield* manager.driverResult(record.provider, "continue", agentId);
            const target = resolveLocalAgentTarget(record.profileName, profiles, undefined, undefined, manager.subagents.providers);
            try {
                validateContextShape(overrides.context);
            }
            catch {
                return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
                    retryable: false, message: "Invalid host-prepared continuation context." }));
            }
            {
                // Even a legacy CLI continuation needs a cross-process reservation.
                // Without a caller key it is not replayable, but it still cannot race a thread.
                const key = overrides.requestKey ?? `legacy-${randomUUID()}`;
                if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key))
                    return Result.err(new AgentTargetError({
                        code: "TARGET_RESOLUTION_FAILED", target: record.profileName, retryable: false, message: "Invalid continuation request key."
                    }));
                const hash = createHash("sha256").update(JSON.stringify([prompt, overrides])).digest("hex");
                const replay = yield* manager.store.reserveContinueResult(agentId, key, hash);
                if (replay)
                    return manager.store.getByIdResult(agentId).map((value) => value);
            }
            const begun = manager.begin(record, prompt, overrides, scope.workspaceId, target);
            if (begun.isErr())
                manager.store.updateResult(agentId, { status: "stopped", error: begun.error.message,
                    errorCode: begun.error.code, errorRetryable: begun.error.retryable });
            return begun;
        });
    }
    get(agentId, scope) {
        const lookup = this.store.getByIdResult(agentId);
        if (lookup.isErr())
            return lookup;
        const record = lookup.value;
        if (!record)
            return Result.err(agentNotFound(agentId));
        const scoped = this.agentWorkspaceResult(record, scope, "get");
        if (scoped.isErr())
            return scoped;
        return Result.ok(record);
    }
    list(scope) {
        return this.authorizeWorkspace(scope.workspaceRoot, scope.workspaceId, "list").andThen((workspaceRoot) => (this.store.listResult({
            workspaceRoot,
        })));
    }
    async close() {
        if (this.closePromise)
            return this.closePromise;
        this.accepting = false;
        for (const controller of this.queuedTurns.values())
            controller.abort();
        const turns = Array.from(this.activeTurns.values());
        this.closePromise = (async () => {
            // Closing pooled runtimes is what interrupts provider turns. Waiting for
            // those turns first can strand a provider process indefinitely.
            await this.pool.close();
            const turnResults = await Promise.allSettled(turns);
            for (const result of turnResults) {
                if (result.status === "rejected") {
                    this.log("warn", "local_agent_close_failed", { error: errorMessage(result.reason) });
                }
            }
            this.execution.close();
            this.ledger.close();
            this.store.close();
        })();
        return this.closePromise;
    }
    get activeTurnCount() {
        return this.activeTurns.size;
    }
    get runtimeCount() {
        return this.pool.size;
    }
    async evictIdle(now) {
        await this.pool.evictIdle(now);
    }
    cancelQueued(agentId, scope) {
        const found = this.get(agentId, scope);
        if (found.isErr())
            return found;
        const controller = this.queuedTurns.get(agentId);
        if (!controller)
            return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
                operation: "cancel_queued", retryable: false, message: "Only a queued, not-yet-started turn may be cancelled here." }));
        controller.abort();
        return this.store.updateResult(agentId, { status: "stopped", error: "Queued task cancelled before provider invocation.",
            errorCode: "PROVIDER_CANCELLED", errorRetryable: false });
    }
    begin(record, prompt, overrides, workspaceId, defaults) {
        if (this.activeTurns.has(record.id)) {
            return Result.err(new AgentConflictError({
                code: "AGENT_CONFLICT",
                agentId: record.id,
                operation: "continue",
                retryable: true,
                message: `Agent ${record.id} already has a running turn.`,
            }));
        }
        let executionId;
        try {
            this.ledger.assertAgentUsable(record.id);
            const prior = this.ledger.latestExecution(record.id);
            const priorRun = prior ? this.ledger.run(prior.run_id) : undefined;
            const reusable = !overrides.workRunId && priorRun?.status === "running" && JSON.parse(priorRun.origin).entryPoint === "devspace_cli"
                ? priorRun.id : undefined;
            const work = overrides.workRunId || reusable
                ? this.ledger.requireScope(overrides.workRunId ?? reusable, record.workspaceRoot, workspaceId)
                : this.ledger.begin({ root: record.workspaceRoot, workspaceId, workItemId: record.workItemId ?? `agent-${record.id}`,
                    runKey: `cli-${randomUUID()}`, title: `DevSpace · ${record.workItemId ?? record.id}`.slice(0, 160),
                    origin: { entryPoint: "devspace_cli", evidence: "server_entry" } });
            executionId = this.ledger.beginExecution({ runId: work.id, agentId: record.id, provider: record.provider,
                model: overrides.model ?? defaults?.model, effort: overrides.effort ?? defaults?.effort });
        }
        catch (error) {
            return Result.err(new AgentStoreError("work_accounting", error, "Unable to establish work ownership; inspect the task/thread state before provider invocation."));
        }
        // Resolve effective capability BEFORE choosing the source lock, not after it.
        const providerConfig = this.subagents.providers.find((provider) => provider.id === record.provider);
        const effectiveMode = overrides.writeMode ?? providerConfig?.writeMode ?? "allowed";
        const analysisOnly = effectiveMode === "read_only" && this.drivers.get(record.provider)?.readOnlyConcurrency === true;
        overrides = { ...overrides, writeMode: effectiveMode };
        const requirement = { workspaceRoot: record.workspaceRoot, kind: "agent", agentId: record.id,
            threadKey: record.providerSessionId ? `${record.provider}:${record.providerSessionId}` : undefined,
            access: analysisOnly ? "read" : "write",
            resources: [...new Set([...(analysisOnly ? [] : this.subagents.sharedResources ?? []), ...overrides.resources ?? []])] };
        let claim;
        let ticket;
        const waitMs = this.subagents.queueWaitMs ?? 300_000;
        try {
            try {
                claim = this.execution.acquire(requirement);
            }
            catch (error) {
                if (!(error instanceof ExecutionConflictError) || waitMs === 0)
                    throw error;
                ticket = this.execution.enqueue(requirement, waitMs);
            }
        }
        catch (error) {
            this.ledger.endExecution(executionId, "failed");
            if (error instanceof ExecutionConflictError)
                return Result.err(new AgentConflictError({
                    code: "AGENT_CONFLICT", agentId: error.agentId, operation: "admission", retryable: true, message: error.message,
                }));
            return Result.err(new AgentStoreError("admission", error, "Unable to establish an execution claim; provider was not invoked."));
        }
        const readOnlyDefaults = (overrides.writeMode ?? providerConfig?.writeMode) === "read_only"
            ? providerConfig?.readOnlyDefaults : undefined;
        // Resolve defaults for this turn, rather than inheriting a previous read-only turn.
        overrides = {
            ...overrides,
            model: overrides.model ?? readOnlyDefaults?.model ?? defaults?.model,
            effort: overrides.effort ?? readOnlyDefaults?.effort ?? defaults?.effort,
        };
        const updated = this.store.updateResult(record.id, {
            status: ticket ? "queued" : "running",
            model: overrides.model ?? record.model,
            effort: overrides.effort ?? record.effort,
            latestResponse: undefined,
            error: undefined,
            errorCode: undefined,
            errorRetryable: undefined,
        });
        if (updated.isErr()) {
            claim?.release();
            ticket?.cancel();
            this.ledger.endExecution(executionId, "failed");
            return updated;
        }
        const controller = new AbortController();
        if (ticket)
            this.queuedTurns.set(record.id, controller);
        // Defer invocation until after the tracking entry is visible. This keeps
        // cleanup correct even if runTurn later gains a synchronous completion path.
        const turn = Promise.resolve().then(async () => {
            try {
                while (!claim && ticket) {
                    if (controller.signal.aborted || !this.accepting)
                        throw new Error("Queue cancelled before provider invocation.");
                    claim = ticket.tryAcquire();
                    if (!claim)
                        await delay(100, undefined, { signal: controller.signal });
                }
                this.queuedTurns.delete(record.id);
                if (controller.signal.aborted || !this.accepting)
                    throw new Error("Queue cancelled before provider invocation.");
                const running = this.store.updateResult(record.id, { status: "running" });
                if (running.isErr())
                    throw running.error;
                await this.runTurn(running.value, prompt, overrides, workspaceId, claim, analysisOnly, executionId);
            }
            catch (error) {
                const existing = this.store.getById(record.id);
                // runTurn already persisted its own error; don't relabel it a queue failure.
                if (existing && ["starting", "queued", "running"].includes(existing.status))
                    this.store.updateResult(record.id, {
                        status: controller.signal.aborted ? "stopped" : "error",
                        error: controller.signal.aborted ? "Queued turn cancelled before provider invocation." : "Execution could not leave the local queue; inspect its claim.",
                        errorCode: controller.signal.aborted ? "PROVIDER_CANCELLED" : "AGENT_CONFLICT", errorRetryable: true,
                    });
                if (!ticket)
                    throw error;
            }
        }).finally(() => {
            try {
                const terminal = this.store.getById(record.id)?.status;
                this.ledger.endExecution(executionId, terminal === "idle" ? "completed" : terminal === "stopped" ? "cancelled" : "failed");
            }
            finally {
                this.queuedTurns.delete(record.id);
                ticket?.cancel();
                claim?.release();
                this.activeTurns.delete(record.id);
            }
        });
        this.activeTurns.set(record.id, turn);
        void turn.catch(() => undefined);
        return updated;
    }
    async runTurn(record, prompt, overrides, workspaceId, claim, analysisOnly = false, executionId) {
        const startedAt = Date.now();
        this.log("info", "agent_run_started", {
            provider: record.provider,
            agentId: record.id,
            providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
        });
        try {
            const authorized = this.authorizeWorkspace(record.workspaceRoot, workspaceId, "run");
            if (authorized.isErr()) {
                this.persistRunError(record, authorized.error, startedAt);
                return;
            }
            const workspaceRoot = authorized.value;
            this.ledger.assertAgentUsable(record.id);
            try {
                verifyHostContext(workspaceRoot, overrides.context);
            }
            catch (error) {
                this.persistRunError(record, new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
                    retryable: false, message: error instanceof Error ? error.message : "Host context is no longer valid." }), startedAt);
                return;
            }
            const authorizedRecord = workspaceRoot === record.workspaceRoot
                ? record
                : { ...record, workspaceRoot };
            const profiles = await this.loadProfilesResult(workspaceRoot, record.profileName);
            if (profiles.isErr()) {
                this.persistRunError(record, profiles.error, startedAt);
                return;
            }
            const profile = this.profileForRecordResult(record, profiles.value);
            if (profile.isErr()) {
                this.persistRunError(record, profile.error, startedAt);
                return;
            }
            const input = this.buildRunInputResult(authorizedRecord, profile.value, prompt, overrides);
            if (input.isErr()) {
                this.persistRunError(record, input.error, startedAt);
                return;
            }
            const driver = this.driverResult(record.provider, "run", record.id);
            if (driver.isErr()) {
                this.persistRunError(record, driver.error, startedAt);
                return;
            }
            input.value.analysisOnly = analysisOnly;
            if (executionId)
                this.ledger.requestedConfiguration(executionId, input.value.model, input.value.effort);
            if (executionId)
                input.value.sessionLabel = this.ledger.sessionTitle(this.ledger.execution(executionId).run_id);
            const context = {
                agentId: record.id,
                provider: driver.value.provider,
                workspaceRoot,
                providerSessionId: record.providerSessionId,
                writeMode: input.value.writeMode,
                model: input.value.model,
                effort: input.value.effort,
                agentDir: this.agentDir,
            };
            const callbacks = {
                onActivity: (activity) => {
                    const saved = this.store.recordActivityResult(record.id, activity);
                    if (saved.isErr())
                        this.log("warn", "agent_progress_persistence_failed", { agentId: record.id, errorCode: saved.error.code });
                },
                onThreadInfo: executionId ? (observation) => { this.ledger.attachThread(executionId, observation); } : undefined,
                onNameResult: executionId ? (success) => { this.ledger.nameResult(executionId, success); } : undefined,
                onRequest: executionId ? () => { this.ledger.requestStarted(executionId); } : undefined,
                onTurnStarted: executionId ? (turnId) => { this.ledger.turnStarted(executionId, turnId); } : undefined,
                onProviderFinished: executionId ? () => { this.ledger.providerFinished(executionId); } : undefined,
                onUsage: (usage) => {
                    const saved = this.store.recordUsageResult(record.id, usage);
                    if (saved.isErr())
                        this.log("warn", "agent_usage_persistence_failed", { agentId: record.id, errorCode: saved.error.code });
                    if (executionId)
                        this.ledger.usage(executionId, usage);
                },
                onSessionId: (providerSessionId) => {
                    claim?.bindThread(`${record.provider}:${providerSessionId}`);
                    const current = this.store.getByIdResult(record.id);
                    if (current.isErr())
                        throw current.error;
                    if (!current.value || current.value.providerSessionId === providerSessionId)
                        return;
                    const updated = this.store.updateResult(record.id, { providerSessionId });
                    if (updated.isErr())
                        throw updated.error;
                },
            };
            // An older/uninstrumented Codex adapter must never turn unknown paid work into zero.
            if (executionId && record.provider === "codex")
                this.ledger.providerDispatchStarted(executionId);
            if (executionId && record.provider === "codex" && !driver.value.reportsWorkLifecycle)
                this.ledger.requestStarted(executionId);
            const result = await this.pool.run(driver.value, context, input.value, callbacks);
            if (result.isErr()) {
                this.persistRunError(record, result.error, startedAt);
                return;
            }
            const runResult = result.value;
            if (analysisOnly) {
                try {
                    verifyHostContext(workspaceRoot, overrides.context);
                }
                catch {
                    this.persistRunError(record, new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
                        retryable: false, message: "Input changed during analysis; this conclusion is not a verified result for the current source. Refresh the host context." }), startedAt);
                    return;
                }
            }
            const current = this.store.getByIdResult(record.id);
            if (current.isErr())
                throw current.error;
            if (!current.value)
                return;
            const updated = this.store.updateResult(record.id, {
                providerSessionId: runResult.providerSessionId ?? current.value.providerSessionId,
                contextSignature: createHash("sha256").update(JSON.stringify([record.provider, input.value.model, input.value.effort,
                    input.value.writeMode, profile.value?.body ?? "", "host-first-v1"])).digest("hex"),
                status: "idle",
                latestResponse: runResult.finalResponse,
                error: undefined,
                errorCode: undefined,
                errorRetryable: undefined,
            });
            if (updated.isErr())
                throw updated.error;
            this.log("info", "agent_run_completed", {
                provider: updated.value.provider,
                agentId: updated.value.id,
                providerSessionIdPrefix: updated.value.providerSessionId?.slice(0, 8),
                durationMs: Math.max(0, Date.now() - startedAt),
            });
        }
        catch (error) {
            if (isLocalAgentError(error)) {
                this.persistRunError(record, error, startedAt);
                return;
            }
            const persisted = this.store.updateResult(record.id, {
                status: "error",
                error: "Unexpected internal subagent failure.",
                errorCode: "AGENT_INTERNAL_ERROR",
                errorRetryable: false,
            });
            this.log("error", "agent_run_failed", {
                provider: record.provider,
                agentId: record.id,
                providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
                durationMs: Math.max(0, Date.now() - startedAt),
                error: "Unexpected internal subagent failure.",
                errorType: error instanceof Error ? error.name : typeof error,
                persistenceFailed: persisted.isErr(),
            });
            throw error;
        }
    }
    persistRunError(record, error, startedAt) {
        const persisted = this.store.updateResult(record.id, {
            status: "error",
            error: error.message,
            errorCode: error.code,
            errorRetryable: error.retryable,
        });
        this.log("error", "agent_run_failed", {
            provider: record.provider,
            agentId: record.id,
            providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
            durationMs: Math.max(0, Date.now() - startedAt),
            errorCode: error.code,
            error: error.message,
            causeType: safeCauseType("cause" in error ? error.cause : undefined),
            persistenceFailed: persisted.isErr(),
        });
    }
    buildRunInputResult(record, profile, prompt, overrides) {
        const isRawProvider = record.profileName === record.provider;
        if (!profile && !isRawProvider) {
            return Result.err(new AgentTargetError({
                code: "UNKNOWN_TARGET",
                target: record.profileName,
                provider: isLocalAgentProvider(record.provider) ? record.provider : undefined,
                retryable: false,
                message: `Subagent profile not found: ${record.profileName}.`,
            }));
        }
        const body = profile?.body.trim();
        const stableSlot = this.drivers.get(record.provider)?.persistentProfileInstructions === true;
        const taskPrompt = contextPrompt(prompt, overrides.context);
        const fullPrompt = body && !stableSlot ? `${body}\n\nTask:\n${taskPrompt}` : taskPrompt;
        return Result.ok({
            prompt: fullPrompt,
            profileInstructions: stableSlot ? body : undefined,
            workspaceRoot: record.workspaceRoot,
            providerSessionId: record.providerSessionId,
            writeMode: overrides.writeMode
                ?? this.subagents.providers.find((provider) => provider.id === record.provider)?.writeMode
                ?? "allowed",
            model: record.model ?? profile?.model,
            effort: record.effort ?? profile?.effort,
            modelOverrideRequested: overrides.model !== undefined,
            effortOverrideRequested: overrides.effort !== undefined,
        });
    }
    profileForRecordResult(record, profiles) {
        if (record.profileName === record.provider)
            return Result.ok(undefined);
        const profile = profiles.find((candidate) => candidate.name === record.profileName);
        if (!profile) {
            return Result.err(new AgentTargetError({
                code: "UNKNOWN_TARGET",
                target: record.profileName,
                provider: isLocalAgentProvider(record.provider) ? record.provider : undefined,
                retryable: false,
                message: `Subagent profile not found: ${record.profileName}.`,
            }));
        }
        if (profile.disabled) {
            return Result.err(new AgentTargetError({
                code: "PROVIDER_DISABLED",
                target: profile.name,
                provider: profile.provider,
                retryable: false,
                message: `Subagent profile is disabled: ${profile.name}.`,
            }));
        }
        return Result.ok(profile);
    }
    driverResult(provider, operation, agentId) {
        if (!isLocalAgentProvider(provider)) {
            return Result.err(new AgentTargetError({
                code: "PROVIDER_NOT_CONFIGURED",
                target: provider,
                operation,
                retryable: false,
                message: `No local agent driver is configured for provider: ${provider}.`,
            }));
        }
        const driver = this.drivers.get(provider);
        if (!driver) {
            return Result.err(new AgentTargetError({
                code: "PROVIDER_NOT_CONFIGURED",
                target: agentId ?? provider,
                provider,
                operation,
                retryable: false,
                message: `No local agent driver is configured for provider: ${provider}.`,
            }));
        }
        return Result.ok(driver);
    }
    providerEnabledResult(provider, target, operation) {
        if (!isLocalAgentProvider(provider))
            return Result.ok(undefined);
        if (isSubagentProviderEnabled(this.subagents, provider))
            return Result.ok(undefined);
        return Result.err(new AgentTargetError({
            code: "PROVIDER_DISABLED",
            target,
            provider,
            operation,
            retryable: false,
            message: `Subagent provider is disabled: ${provider}.`,
        }));
    }
    acceptingResult(operation, agentId) {
        if (this.accepting)
            return Result.ok(undefined);
        return Result.err(new AgentConflictError({
            code: "AGENT_CONFLICT",
            agentId,
            operation,
            retryable: false,
            message: "Local agent manager is closed.",
        }));
    }
    authorizeWorkspace(workspaceRoot, workspaceId, operation) {
        const normalized = resolve(workspaceRoot);
        if (!workspaceId || !this.allowedRoots)
            return Result.ok(normalized);
        try {
            return Result.ok(assertAllowedPath(normalized, [...this.allowedRoots]));
        }
        catch (cause) {
            return Result.err(new AgentScopeError({
                code: "WORKSPACE_NOT_ALLOWED",
                operation,
                retryable: false,
                cause,
                message: "Workspace root is outside configured allowed roots.",
            }));
        }
    }
    agentWorkspaceResult(record, scope, operation) {
        const workspaceRoot = this.authorizeWorkspace(scope.workspaceRoot, scope.workspaceId, operation);
        if (workspaceRoot.isErr())
            return workspaceRoot;
        if (workspaceRoot.value !== record.workspaceRoot) {
            return Result.err(new AgentScopeError({
                code: "WORKSPACE_MISMATCH",
                agentId: record.id,
                workspaceId: scope.workspaceId,
                operation,
                retryable: false,
                message: `Subagent ${record.id} belongs to a different workspace.`,
            }));
        }
        return Result.ok(undefined);
    }
    async loadProfilesResult(workspaceRoot, target) {
        try {
            return Result.ok(await this.loadProfiles(workspaceRoot));
        }
        catch (cause) {
            if (isProgrammerDefect(cause))
                throw cause;
            return Result.err(new AgentTargetError({
                code: "TARGET_RESOLUTION_FAILED",
                target,
                retryable: false,
                cause,
                message: "Unable to load subagent profiles.",
            }));
        }
    }
    log(level, event, fields) {
        this.logger?.(level, event, fields);
    }
}
export function createLocalAgentManager(options) {
    return new LocalAgentManager(options);
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function safeCauseType(cause) {
    if (cause instanceof Error)
        return cause.name;
    if (cause && typeof cause === "object" && "error" in cause) {
        const nested = cause.error;
        if (nested instanceof Error)
            return nested.name;
    }
    return cause === undefined ? undefined : typeof cause;
}
function agentNotFound(agentId) {
    return new AgentTargetError({
        code: "AGENT_NOT_FOUND",
        target: agentId,
        retryable: false,
        message: `Unknown subagent id: ${agentId}.`,
    });
}
