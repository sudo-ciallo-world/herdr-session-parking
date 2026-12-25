import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, relative, isAbsolute, join } from "node:path";
import * as z from "zod/v4";
const registration = z.object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    machineId: z.string().regex(/^[a-f0-9]{32}$/),
    paneId: z.string().regex(/^w[0-9]+:p[0-9]+$/),
    sessionPath: z.string().startsWith("/"),
    localRoots: z.array(z.string()).min(1),
}).strict();
const request = z.object({
    action: z.enum(["list", "status", "submit", "observe", "logs", "result", "cancelQueued"]),
    agentId: z.string().optional(),
    taskKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).optional(),
    prompt: z.string().min(1).max(48_000).optional(),
    limit: z.number().int().min(1).max(100).optional(),
});
export const runRemoteCommand = (file, args, input) => new Promise((accept, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "", tooLarge = false;
    const timer = setTimeout(() => child.kill(), 25_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
        if (output.length + chunk.length > 2_000_000) {
            tooLarge = true;
            child.kill();
        }
        else
            output += chunk;
    });
    // SSH stderr can contain provider or authentication details. Never surface it.
    child.stderr.resume();
    child.stdin.on("error", () => { });
    child.on("error", () => { clearTimeout(timer); reject(new Error("Remote transport could not start.")); });
    child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 || tooLarge)
            reject(new Error("Remote transport unavailable; observe the same taskKey before retrying a submission."));
        else
            accept(output);
    });
    child.stdin.end(input ?? "");
});
export class RemoteHerdrAgents {
    stateDir;
    runner;
    constructor(stateDir, runner = runRemoteCommand) {
        this.stateDir = stateDir;
        this.runner = runner;
    }
    async call(workspaceRoot, value) {
        const input = request.parse(value);
        let entries = [];
        try {
            entries = z.object({ agents: z.array(registration).max(16) }).parse(JSON.parse(await readFile(join(this.stateDir, "remote-herdr-agents.json"), "utf8"))).agents;
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw new Error("Invalid remote Herdr registration.");
        }
        const authorized = entries.filter((entry) => entry.localRoots.some((root) => {
            const path = relative(resolve(root), resolve(workspaceRoot));
            return path === "" || (path !== ".." && !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(path));
        }));
        if (input.action === "list")
            return { agents: authorized.map(({ localRoots: _, ...entry }) => ({
                    ...entry, remote: true, transport: "ssh-herdr", connection: "not_probed",
                    tool: "remote_agent", nextAction: "status",
                })) };
        const target = authorized.find((entry) => entry.id === input.agentId);
        if (!target)
            throw new Error("Remote agent is not registered for this workspace.");
        if (input.action === "submit" && (!input.taskKey || !input.prompt))
            throw new Error("submit requires taskKey and prompt.");
        if (["observe", "logs", "result", "cancelQueued"].includes(input.action) && !input.taskKey)
            throw new Error("This action requires taskKey.");
        const machines = JSON.parse(await this.runner("herdr", ["machine", "list", "--json"]));
        const machine = machines.find((item) => item.id === target.machineId && item.enabled);
        if (!machine?.target || !/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/.test(machine.target))
            throw new Error("Saved Herdr machine must be enabled and have a valid SSH target.");
        const scope = createHash("sha256").update(resolve(workspaceRoot).toLowerCase()).digest("hex");
        const result = JSON.parse(await this.runner("ssh", [
            "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10",
            "-o", "ServerAliveCountMax=2", machine.target,
            "python3 ~/.local/share/taskquay-herdr-agent/worker.py request",
        ], JSON.stringify({ ...input, scope, paneId: target.paneId, sessionPath: target.sessionPath, herdrSession: machine.session ?? "default" })));
        return { ...result, agentId: target.id, machineId: machine.id, machineLabel: machine.label, remote: true };
    }
}
export function registerRemoteHerdrTool({ server, config, workspaces }) {
    const agents = new RemoteHerdrAgents(config.stateDir);
    server.registerTool("remote_agent", {
        title: "Manage a remote Herdr agent",
        description: "Discover registered real remote Herdr/OMP agents and submit durable sequential tasks to their existing sessions. Use list, then status to verify identity/connectivity. submit requires a stable taskKey; identical retries return the same task without rerunning. observe/logs/result reconnect by taskKey. Tasks run on the remote server after local SSH/client disconnect. Ambiguous submissions require reconciliation, never blind replay. No model or approval overrides; blocked agents require user input.",
        inputSchema: { workspaceId: z.string(), ...request.shape },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, async (input) => {
        try {
            if (config.toolsReadOnly && ["submit", "cancelQueued"].includes(input.action))
                throw new Error("Remote writes are disabled in read-only mode.");
            const workspace = workspaces.getWorkspace(input.workspaceId);
            const { workspaceId: _, ...operation } = input;
            const result = await agents.call(workspace.root, operation);
            return { content: [{ type: "text", text: JSON.stringify(result) }], isError: Boolean(result.error) };
        }
        catch (error) {
            return { content: [{ type: "text", text: JSON.stringify({ error: error instanceof Error ? error.message : "Remote agent unavailable." }) }], isError: true };
        }
    });
}
