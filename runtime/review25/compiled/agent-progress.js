/** Deliberately closed vocabulary. Never retain provider text, arguments or output. */
export const toolCategories = ["build", "test", "command", "read", "edit", "tool"];
export function decodeAgentProgress(value) {
    if (!value || typeof value !== "object")
        return undefined;
    const p = value;
    const date = (v) => typeof v === "string" && v.length <= 30 && Number.isFinite(Date.parse(v));
    if (!["queued", "preparing", "provider", "tool", "finished"].includes(String(p.phase)) || !date(p.startedAt) || !date(p.lastActivityAt))
        return undefined;
    return { phase: p.phase, startedAt: p.startedAt, lastActivityAt: p.lastActivityAt,
        ...(date(p.admittedAt) ? { admittedAt: p.admittedAt } : {}),
        ...(toolCategories.includes(p.toolCategory) ? { toolCategory: p.toolCategory } : {}) };
}
/** Classify only known item envelopes; command matching is a hint, never a claim of success. */
export function codexActivity(method, value) {
    if (method !== "item/started" && method !== "item/completed")
        return undefined;
    const item = value && typeof value === "object" ? value.item : undefined;
    if (!item || typeof item !== "object")
        return undefined;
    if (method === "item/completed")
        return { phase: "provider" };
    switch (item.type) {
        case "commandExecution": {
            const command = typeof item.command === "string" ? item.command.slice(0, 4096) : "";
            const toolCategory = /\b(?:test|vitest|pytest)\b/i.test(command) ? "test"
                : /\b(?:build|assemble\w*|tsc)\b/i.test(command) ? "build" : "command";
            return { phase: "tool", toolCategory };
        }
        case "fileChange": return { phase: "tool", toolCategory: "edit" };
        case "mcpToolCall":
        case "dynamicToolCall":
        case "webSearch": return { phase: "tool", toolCategory: "tool" };
        case "agentMessage":
        case "reasoning": return { phase: "provider" };
        default: return undefined;
    }
}
