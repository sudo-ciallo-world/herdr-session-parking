import { McpServer, } from "@modelcontextprotocol/server";
export function createModernMcpServerAdapter(serverInfo, options) {
    const server = new McpServer(serverInfo, options);
    const registerModernTool = server.registerTool.bind(server);
    const registerModernResource = server.registerResource.bind(server);
    const registrationTarget = {
        registerTool: ((name, definition, handler) => registerModernTool(name, definition, async (input, context) => handler(input, legacyToolHandlerExtra(context)))),
        registerResource: ((...args) => {
            const callback = args.at(-1);
            return registerModernResource(...args.slice(0, -1), (...callbackArgs) => {
                const context = callbackArgs.at(-1);
                return callback(...callbackArgs.slice(0, -1), legacyToolHandlerExtra(context));
            });
        }),
    };
    return {
        server,
        registrationTarget,
    };
}
export function compileMcpRegistrationSurface(registerSurface) {
    const registrations = [];
    const recordingTarget = {
        registerTool: ((...args) => {
            registrations.push((target) => {
                target.registerTool(...args);
            });
        }),
        registerResource: ((...args) => {
            registrations.push((target) => {
                target.registerResource(...args);
            });
        }),
    };
    registerSurface(recordingTarget);
    const compiled = Object.freeze(registrations.slice());
    return (target) => {
        for (const replay of compiled)
            replay(target);
    };
}
export function modernMcpAdapterErrorLogFields(error) {
    const cause = error.cause;
    return {
        error: error.message,
        errorName: error.name,
        ...(cause === undefined ? {} : {
            cause: cause instanceof Error
                ? { name: cause.name, message: cause.message }
                : { name: typeof cause, message: String(cause) },
        }),
    };
}
function legacyToolHandlerExtra(context) {
    return {
        signal: context.mcpReq.signal,
        authInfo: context.http?.authInfo,
        sessionId: context.sessionId,
        _meta: context.mcpReq._meta,
        requestId: context.mcpReq.id,
        requestInfo: context.http?.req,
        sendNotification: context.mcpReq.notify,
        sendRequest: context.mcpReq.send,
    };
}
