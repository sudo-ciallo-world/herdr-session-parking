import * as z from "zod/v4";
import { randomUUID } from "node:crypto";
import { digest, WorkLedger } from "../work-ledger.js";
import { deliverySchema, publishDelivery, WorkRunViews } from "../work-run-views.js";
/** Registration-only targets deliberately have no transport/server instance.
 * Legacy direct callers may expose a client label; otherwise leave it unknown
 * instead of accessing a server captured before the per-request handler exists. */
export function registeredClientLabel(target) {
    if (!("server" in target))
        return undefined;
    const legacy = target.server;
    const name = legacy?.getClientVersion?.()?.name;
    return typeof name === "string" ? name.slice(0, 120) : undefined;
}
export function hostOrigin(extra, clientLabel, modelLabel) {
    const session = extra._meta?.["openai/session"];
    const reportedChatGPT = typeof session === "string" && session.length > 0;
    return { entryPoint: reportedChatGPT ? "chatgpt_mcp" : "other_mcp",
        evidence: reportedChatGPT || clientLabel ? "client_reported" : "server_entry",
        clientLabel: clientLabel?.slice(0, 120), modelLabel: modelLabel?.slice(0, 80),
        clientIdHash: extra.authInfo?.clientId ? digest(extra.authInfo.clientId).slice(0, 24) : undefined,
        conversationHash: reportedChatGPT ? digest(session).slice(0, 24) : undefined };
}
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/);
const evidenceSchema = z.array(z.object({ label: z.string().max(200), reference: z.string().max(1200),
    outcome: z.enum(["passed", "failed", "not_run"]) }).strict()).max(40);
export function registerWorkTaskTool({ server, config, workspaces, processSessions }) {
    server.registerTool("work_task", {
        title: "Track work and return Codex token receipt",
        description: "Begin a top-level work run BEFORE direct host reads, commands or delegation. A running work run means the current user goal is not yet complete: while a safe executable next step exists, diagnose tool failures, retry or use an alternative, review child results, and continue through verification. Do not return a final answer offering to continue later. Finish only after all child work stops and acceptance is explicit, or record a concrete blocker that cannot be removed without user/external action. Prefer snapshot for repeatable status and its mayReturnFinal/safeNextAction decision. This is a bounded state machine, not an infinite loop. This tool never starts model inference.",
        inputSchema: {
            workspaceId: z.string(), action: z.enum(["begin", "record", "finish", "get", "list", "snapshot", "history"]),
            workRunId: z.string().optional(), workItemId: key.optional(), runKey: key.optional(),
            title: z.string().min(1).max(200).optional(), hostModelLabel: z.string().max(80).optional(),
            requestKey: key.optional(), kind: z.string().max(64).optional(), label: z.string().max(200).optional(),
            status: z.enum(["completed", "failed", "cancelled"]).optional(),
            acceptance: z.enum(["passed", "failed", "not_applicable"]).optional(),
            summary: z.string().max(4000).optional(), evidence: evidenceSchema.optional(),
            delivery: deliverySchema.optional().describe("Explicit host verification checkpoint. sourceHash is SHA-256 of JSON.stringify(sources) in given order; files are checked only on publication, never on snapshot. No config/key files. Not deployment acceptance."),
            knownRevision: z.string().optional(),
            expectedSourceHash: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Compare publication with the consumer's expected source manifest, without reading the checkout."),
            cursor: z.string().max(2000).optional(), limit: z.number().int().min(1).max(100).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (input, extra) => {
        const workspace = workspaces.getWorkspace(input.workspaceId);
        const ledger = new WorkLedger(config.stateDir);
        const reply = (data, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(data) }], isError });
        try {
            if (input.action === "begin") {
                if (!input.workItemId || !input.runKey || !input.title)
                    throw new Error("begin requires workItemId, runKey and title.");
                const run = ledger.begin({ root: workspace.root, workspaceId: workspace.id, workItemId: input.workItemId,
                    runKey: input.runKey, title: input.title, origin: hostOrigin(extra, registeredClientLabel(server), input.hostModelLabel) });
                return reply({ ...ledger.receipt(run.id), goalState: "acceptance_pending", mayReturnFinal: false,
                    safeNextAction: { tool: "work_task", action: "execute_goal", workRunId: run.id },
                    instruction: "Continue the current user goal until verified completion or a concrete non-recoverable blocker; do not stop with an offer to continue.",
                    consolePath: `/console/?project=${run.project_id}&run=${run.id}` });
            }
            if (input.action === "list")
                return reply(ledger.listRuns(ledger.project(workspace.root).id));
            if (!input.workRunId)
                throw new Error("workRunId is required.");
            const run = ledger.requireScope(input.workRunId, workspace.root, workspace.id);
            const views = new WorkRunViews(ledger);
            if (input.action === "snapshot")
                return reply(views.snapshot(run.id, input.knownRevision, input.expectedSourceHash));
            if (input.action === "history")
                return reply(views.history(run.id, input.cursor, input.limit));
            if (input.action === "record") {
                if (input.delivery) {
                    if (!input.requestKey)
                        throw new Error("Delivery record requires requestKey.");
                    if (input.kind || input.label || input.evidence || input.status)
                        throw new Error("Delivery uses typed fields only; omit legacy record fields.");
                    const operationId = await processSessions.readWorkspace(workspace.root, async () => publishDelivery(ledger, run.id, workspace.root, input.requestKey, input.delivery));
                    return reply({ operationId, snapshot: views.snapshot(run.id) });
                }
                if (input.kind === "delivery.v1")
                    throw new Error("Reserved delivery kind requires typed delivery publication.");
                if (!input.requestKey || !input.label)
                    throw new Error("record requires requestKey and label.");
                const operationId = ledger.operation({ runId: run.id, requestKey: input.requestKey, kind: input.kind ?? "verification",
                    label: input.label, status: input.status ?? "completed", evidence: input.evidence });
                return reply({ operationId, receipt: ledger.receipt(run.id) });
            }
            if (input.action === "finish") {
                if (!input.status || !input.acceptance || input.summary === undefined)
                    throw new Error("finish requires status, acceptance and summary.");
                if (processSessions.executionCoordinator?.inspect(workspace.root).length)
                    throw new Error("Managed claims/waiters remain; inspect and reconcile them before closing work.");
                return reply({ ...ledger.finish(run.id, { status: input.status, acceptance: input.acceptance,
                        summary: input.summary, evidence: input.evidence ?? [] }), goalState: "terminal", mayReturnFinal: true,
                    completionDecision: input.status === "completed" ? "verified_completion" : "terminal_failure_or_blocker" });
            }
            return reply(ledger.detail(run.project_id, run.id));
        }
        catch (error) {
            return reply({ code: "WORK_STATE", message: error instanceof Error ? error.message : "Work operation failed.",
                retryable: true, blocker: false, mayReturnFinal: false,
                nextAction: "Diagnose this failure, correct the input or use a safe alternative, then continue the running work run." }, true);
        }
        finally {
            ledger.close();
        }
    });
}
/** A short-lived ledger handle; no raw command/source text is collected. */
export async function trackedWork(stateDir, workRunId, scope, kind, action) {
    if (!workRunId)
        return action();
    const ledger = new WorkLedger(stateDir);
    let operationId;
    try {
        ledger.requireScope(workRunId, scope.root, scope.workspaceId);
        operationId = ledger.operation({ runId: workRunId, requestKey: `${kind}:${randomUUID()}`,
            kind, label: kind, status: "running" });
        const result = await action();
        const failed = result !== null && typeof result === "object" && "isError" in result && result.isError === true;
        ledger.endOperation(operationId, failed ? "failed" : "completed");
        return result;
    }
    catch (error) {
        if (operationId)
            ledger.endOperation(operationId, "failed");
        throw error;
    }
    finally {
        ledger.close();
    }
}
