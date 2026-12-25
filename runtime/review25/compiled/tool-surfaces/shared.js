import * as z from "zod/v4";
import { logEvent, commandPreview } from "../logger.js";
import { WORKSPACE_APP_URI, } from "./types.js";
export function resultOutputSchema(extra = {}) {
    return {
        result: z
            .string()
            .describe("Model-readable result text for follow-up reasoning and plain MCP hosts."),
        ...extra,
    };
}
export function workspaceAppDescriptorMeta(config) {
    if (!config.uiEnabled)
        return { _meta: {} };
    return {
        _meta: {
            ui: {
                resourceUri: WORKSPACE_APP_URI,
                visibility: ["model"],
            },
        },
    };
}
export function logToolCall(config, fields) {
    if (!config.logging.toolCalls)
        return;
    const { command, ...safeFields } = fields;
    logEvent(config.logging, fields.success ? "info" : "warn", "tool_call", {
        ...safeFields,
        commandPreview: config.logging.shellCommands && command
            ? commandPreview(command)
            : undefined,
    });
}
export async function runLoggedToolOperation(config, fields, startedAt, operation) {
    try {
        const result = await operation();
        logToolCall(config, {
            ...fields,
            success: true,
            durationMs: Math.round(performance.now() - startedAt),
        });
        return result;
    }
    catch (error) {
        logToolCall(config, {
            ...fields,
            success: false,
            durationMs: Math.round(performance.now() - startedAt),
            error: error instanceof Error ? error.message : String(error),
        });
        throw error;
    }
}
export function contentText(content) {
    return content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n");
}
function toolErrorPreview(content) {
    const text = contentText(content).replace(/\s+/g, " ").trim();
    if (!text)
        return undefined;
    return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}
export function logFailedToolResponse(config, fields, content, startedAt) {
    logToolCall(config, {
        ...fields,
        success: false,
        durationMs: Math.round(performance.now() - startedAt),
        error: toolErrorPreview(content),
    });
}
export function textBlock(text) {
    return { type: "text", text };
}
export function countDiffStats(diff) {
    if (!diff)
        return { additions: 0, removals: 0 };
    let additions = 0;
    let removals = 0;
    for (const line of diff.split("\n")) {
        if (line.startsWith("+") && !line.startsWith("+++"))
            additions++;
        if (line.startsWith("-") && !line.startsWith("---"))
            removals++;
    }
    return { additions, removals };
}
