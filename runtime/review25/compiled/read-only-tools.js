const allowed = new Set(["open_workspace", "read", "workspace_context", "work_task", "agent_task"]);
/** Enforce at invocation, including calls from clients with cached tool schemas. */
export function guardReadOnlyCall(name, input) {
    if (!allowed.has(name))
        return "This TaskQuay connection is read-only; file writes and shell execution are disabled.";
    if (name === "open_workspace" && (input.createDirectory === true || input.mode === "worktree")) {
        return "Read-only access permits existing checkout directories only.";
    }
    if (name === "agent_task" && !["start", "observe", "list", "claims", "usage", "cancelQueued"].includes(String(input.action))) {
        return "Read-only connection does not resume existing agents with potentially different permissions; start a read-only task.";
    }
    return undefined;
}
export function withReadOnlyTools(server) {
    return {
        registerTool: ((...args) => {
            const name = args[0];
            const handler = args.at(-1);
            const definition = args[1];
            return server.registerTool(name, { ...definition, description: `[READ-ONLY CONNECTION] ${definition.description ?? ""}` }, async (...params) => {
                const input = (params[0] ?? {});
                const message = guardReadOnlyCall(name, input);
                if (message)
                    return { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "READ_ONLY_CONNECTION", message }) }] };
                if (name === "agent_task" && input.action === "start")
                    params[0] = { ...input, readOnly: true };
                return handler(...params);
            });
        }),
        registerResource: server.registerResource.bind(server),
    };
}
