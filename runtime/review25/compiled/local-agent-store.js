import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Result } from "better-result";
import { openDatabase } from "./db/client.js";
import { AgentConflictError, AgentStoreError, isProgrammerDefect } from "./local-agent-errors.js";
import { recordAgentUsage, readAgentUsage } from "./agent-usage.js";
import { decodeAgentProgress } from "./agent-progress.js";
export class LocalAgentStore {
    stateDir;
    database;
    constructor(stateDir) {
        this.stateDir = stateDir;
        this.database = openDatabase(stateDir);
    }
    recordUsageResult(agentId, usage) {
        return storeResult("usage", () => recordAgentUsage(this.database.sqlite, agentId, usage));
    }
    usage(agentId) { return readAgentUsage(this.database.sqlite, agentId); }
    recordActivityResult(agentId, activity) {
        return storeResult("activity", () => {
            const record = this.getById(agentId);
            if (!record || record.status !== "running" || !record.progress)
                return;
            const now = new Date().toISOString();
            const next = decodeAgentProgress({ ...record.progress, phase: activity.phase,
                toolCategory: activity.phase === "tool" ? activity.toolCategory : undefined, lastActivityAt: now });
            if (!next)
                return;
            // Coalesce identical activity to at most one persisted heartbeat per second.
            if (next.phase === record.progress.phase && next.toolCategory === record.progress.toolCategory &&
                Date.parse(now) - Date.parse(record.progress.lastActivityAt) < 1000)
                return;
            this.database.sqlite.prepare("update local_agent_sessions set progress=? where id=?").run(JSON.stringify(next), agentId);
        });
    }
    list(scope = {}) {
        let rows;
        if (scope.workspaceId && scope.workspaceRoot) {
            rows = this.database.sqlite
                .prepare(`select * from local_agent_sessions
           where workspace_id = ? and workspace_root = ?
           order by updated_at desc`)
                .all(scope.workspaceId, resolve(scope.workspaceRoot));
        }
        else if (scope.workspaceId) {
            rows = this.database.sqlite
                .prepare(`select * from local_agent_sessions
           where workspace_id = ?
           order by updated_at desc`)
                .all(scope.workspaceId);
        }
        else if (scope.workspaceRoot) {
            rows = this.database.sqlite
                .prepare(`select * from local_agent_sessions
           where workspace_root = ?
           order by updated_at desc`)
                .all(resolve(scope.workspaceRoot));
        }
        else {
            rows = this.database.sqlite
                .prepare("select * from local_agent_sessions order by updated_at desc")
                .all();
        }
        return rows.map(rowToLocalAgentRecord);
    }
    listResult(scope = {}) {
        return storeResult("list", () => this.list(scope));
    }
    create(input) {
        const now = new Date().toISOString();
        const record = {
            id: `agt_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
            workspaceId: input.workspaceId,
            workspaceRoot: resolve(input.workspaceRoot),
            profileName: input.profileName,
            provider: input.provider,
            model: input.model,
            effort: input.effort,
            status: "starting",
            createdAt: now,
            updatedAt: now,
        };
        this.database.sqlite
            .prepare(`insert into local_agent_sessions (
          id,
          workspace_id,
          workspace_root,
          profile_name,
          provider,
          model,
          effort,
          status,
          created_at,
          updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(record.id, record.workspaceId ?? null, record.workspaceRoot, record.profileName, record.provider, record.model ?? null, record.effort ?? null, record.status, record.createdAt, record.updatedAt);
        return record;
    }
    createResult(input) {
        return storeResult("create", () => this.create(input));
    }
    createTaskResult(input, task, reuseContext = true) {
        try {
            return Result.ok(this.database.sqlite.transaction(() => {
                if (task) {
                    const existing = this.database.sqlite.prepare(`select agent_id, request_hash from agent_task_keys
            where workspace_root = ? and target = ? and task_key = ? order by rowid desc limit 1`)
                        .get(task.canonicalRoot, input.profileName, task.key);
                    if (existing) {
                        if (existing.request_hash !== task.hash)
                            throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId: existing.agent_id,
                                operation: "task_identity", retryable: false,
                                message: `Task key already belongs to ${existing.agent_id}. Use continue for related follow-up work; do not overwrite or replay the original request.` });
                        const record = this.getById(existing.agent_id);
                        if (!record)
                            throw new Error("Task identity references a missing agent.");
                        return { record, reused: true };
                    }
                }
                let record;
                let resumedContext = false;
                if (reuseContext && input.contextKey && input.workItemId && input.contextSignature) {
                    const found = this.database.sqlite.prepare(`select * from local_agent_sessions where workspace_root = ?
            and profile_name = ? and work_item_id = ? and context_key = ?
            and context_signature = ? and status in ('starting', 'queued', 'running', 'idle')
            order by updated_at desc limit 1`)
                        .get(resolve(input.workspaceRoot), input.profileName, input.workItemId, input.contextKey, input.contextSignature);
                    if (found) {
                        if (found.status !== "idle")
                            throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId: found.id,
                                operation: "context_affinity", retryable: true,
                                message: "The related session is occupied. Observe it, then continue; do not create another copy of its context." });
                        if (found.provider_session_id) {
                            record = this.update(found.id, { status: "starting" });
                            resumedContext = true;
                        }
                    }
                }
                if (!record) {
                    record = this.create(input);
                    this.database.sqlite.prepare(`update local_agent_sessions set context_key = ?, context_signature = ?, work_item_id = ? where id = ?`)
                        .run(input.contextKey ?? null, input.contextSignature ?? null, input.workItemId ?? null, record.id);
                    record = this.getById(record.id);
                }
                if (task)
                    this.database.sqlite.prepare(`insert into agent_task_keys
          (workspace_root, workspace_scope, target, task_key, request_hash, agent_id) values (?, ?, ?, ?, ?, ?)`)
                        .run(task.canonicalRoot, task.canonicalRoot, input.profileName, task.key, task.hash, record.id);
                return { record, reused: false, resumedContext };
            }).immediate());
        }
        catch (error) {
            return Result.err(AgentConflictError.is(error) ? error : new AgentStoreError("task_identity", error));
        }
    }
    reserveContinueResult(agentId, key, hash) {
        try {
            return Result.ok(this.database.sqlite.transaction(() => {
                const old = this.database.sqlite.prepare("select request_hash from agent_continue_keys where agent_id = ? and request_key = ?")
                    .get(agentId, key);
                if (old) {
                    if (old.request_hash !== hash)
                        throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId, operation: "continue_identity",
                            retryable: false, message: "Continuation key already belongs to a different request." });
                    return true;
                }
                const record = this.getById(agentId);
                if (!record || ["starting", "queued", "running"].includes(record.status))
                    throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
                        operation: "continue", retryable: true, message: "This session already has pending work. Observe it before continuing." });
                this.database.sqlite.prepare("insert into agent_continue_keys(agent_id, request_key, request_hash) values (?, ?, ?)").run(agentId, key, hash);
                this.update(agentId, { status: "starting" });
                return false;
            }).immediate());
        }
        catch (error) {
            return Result.err(AgentConflictError.is(error) ? error : new AgentStoreError("continue_identity", error));
        }
    }
    getById(id) {
        const exact = this.database.sqlite
            .prepare(`select * from local_agent_sessions
         where id = ?
         limit 1`)
            .get(id);
        return exact ? rowToLocalAgentRecord(exact) : undefined;
    }
    getByIdResult(id) {
        return storeResult("get", () => this.getById(id));
    }
    /**
     * Compatibility alias for callers that already use the store directly.
     * Identity lookup is exact and never falls back to provider session IDs.
     */
    get(id) {
        return this.getById(id);
    }
    update(id, patch) {
        const current = this.getById(id);
        if (!current)
            throw new Error(`Unknown subagent id: ${id}`);
        const updated = {
            ...current,
            ...patch,
            updatedAt: new Date().toISOString(),
        };
        if (patch.status && (patch.status !== current.status || patch.status === "starting" || !current.progress)) {
            const reset = patch.status === "starting" || !current.progress || ["idle", "error", "stopped"].includes(current.status);
            const startedAt = reset ? updated.updatedAt : current.progress.startedAt;
            updated.progress = { startedAt, lastActivityAt: updated.updatedAt,
                admittedAt: patch.status === "running" ? (reset ? updated.updatedAt : current.progress?.admittedAt ?? updated.updatedAt)
                    : reset ? undefined : current.progress?.admittedAt,
                phase: patch.status === "queued" ? "queued" : patch.status === "starting" ? "preparing"
                    : patch.status === "running" ? "provider" : "finished" };
        }
        this.database.sqlite
            .prepare(`update local_agent_sessions set
          workspace_id = ?,
          workspace_root = ?,
          profile_name = ?,
          provider = ?,
          model = ?,
          effort = ?,
          provider_session_id = ?,
          status = ?,
          latest_response = ?,
          error = ?,
          error_code = ?,
          error_retryable = ?,
          context_key = ?,
          context_signature = ?,
          work_item_id = ?,
          updated_at = ?,
          progress = ?
         where id = ?`)
            .run(updated.workspaceId ?? null, resolve(updated.workspaceRoot), updated.profileName, updated.provider, updated.model ?? null, updated.effort ?? null, updated.providerSessionId ?? null, updated.status, updated.latestResponse ?? null, updated.error ?? null, updated.errorCode ?? null, updated.errorRetryable === undefined ? null : String(updated.errorRetryable), updated.contextKey ?? null, updated.contextSignature ?? null, updated.workItemId ?? null, updated.updatedAt, updated.progress ? JSON.stringify(decodeAgentProgress(updated.progress)) : null, updated.id);
        return updated;
    }
    updateResult(id, patch) {
        return storeResult("update", () => this.update(id, patch));
    }
    reconcileActiveRuns(message = "DevSpace restarted while this agent turn was running.") {
        const now = new Date().toISOString();
        const result = this.database.sqlite
            .prepare(`update local_agent_sessions
         set status = 'error', error = ?, error_code = 'DAEMON_UNAVAILABLE', error_retryable = 'true', updated_at = ?
         where status in ('starting', 'queued', 'running')`)
            .run(message, now);
        return Number(result.changes);
    }
    reconcileActiveRunsResult(message = "DevSpace restarted while this agent turn was running.") {
        return storeResult("reconcile_active_runs", () => this.reconcileActiveRuns(message));
    }
    close() {
        this.database.close();
    }
}
export function createLocalAgentStore(stateDir) {
    return new LocalAgentStore(stateDir);
}
function rowToLocalAgentRecord(row) {
    return {
        progress: row.progress ? decodeAgentProgress(JSON.parse(row.progress)) : undefined,
        id: row.id,
        workspaceId: row.workspace_id ?? undefined,
        workspaceRoot: row.workspace_root,
        profileName: row.profile_name,
        provider: row.provider,
        model: row.model ?? undefined,
        effort: row.effort ?? undefined,
        providerSessionId: row.provider_session_id ?? undefined,
        status: readStatus(row.status),
        latestResponse: row.latest_response ?? undefined,
        error: row.error ?? undefined,
        errorCode: row.error_code ?? undefined,
        errorRetryable: readOptionalBoolean(row.error_retryable),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        contextKey: row.context_key ?? undefined,
        contextSignature: row.context_signature ?? undefined,
        workItemId: row.work_item_id ?? undefined,
    };
}
function readOptionalBoolean(value) {
    if (value === "true")
        return true;
    if (value === "false")
        return false;
    return undefined;
}
function storeResult(operation, run) {
    try {
        return Result.ok(run());
    }
    catch (cause) {
        if (isProgrammerDefect(cause))
            throw cause;
        return Result.err(new AgentStoreError(operation, cause));
    }
}
function readStatus(status) {
    if (status === "starting" ||
        status === "queued" ||
        status === "running" ||
        status === "idle" ||
        status === "error" ||
        status === "stopped") {
        return status;
    }
    return "error";
}
