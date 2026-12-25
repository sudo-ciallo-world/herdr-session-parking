import { randomBytes } from "node:crypto";
import { normalizeProjectPath, prepareProjectRoots } from "./codex-projects.js";
import { mkdir, opendir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import { loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import { createManagedWorktree } from "./git-worktrees.js";
import { AccessDeniedError, assertAllowedPath, expandHomePath, isPathInsideRoot, resolveAllowedPath, } from "./roots.js";
import { loadWorkspaceSkills, resolveSkillReadPath, } from "./skills.js";
import { loadLocalAgentProfiles, } from "./local-agent-profiles.js";
const MAX_CACHED_WORKSPACES = 32;
export class WorkspaceRegistry {
    config;
    store;
    workspaces = new Map();
    pendingCheckoutOpens = new Map();
    constructor(config, store) {
        this.config = config;
        this.store = store;
    }
    async openWorkspace(input, openOptions = {}) {
        const requested = typeof input === "string" ? { path: input } : input;
        const workspaceInput = { ...requested, path: assertAllowedPath(normalizeProjectPath(requested.path), this.config.allowedRoots) };
        const conversationScopeId = openOptions.conversationScopeId;
        if (!conversationScopeId || !this.store) {
            await prepareProjectRoots([workspaceInput.path], this.config.allowedRoots, workspaceInput.createDirectory ?? false);
            return this.openNewWorkspace(workspaceInput);
        }
        const projectKey = await this.conversationProjectKey(workspaceInput);
        const mode = workspaceInput.mode ?? "checkout";
        if (mode === "worktree") {
            await prepareProjectRoots([workspaceInput.path], this.config.allowedRoots, workspaceInput.createDirectory ?? false);
            const context = await this.openWorktreeWorkspace(workspaceInput.path, workspaceInput.baseRef);
            return {
                ...context,
                // A new worktree always has its own workspace-specific context.
                includeBootstrapContext: true,
            };
        }
        const targetKey = this.conversationCheckoutTargetKey(projectKey);
        const operationKey = JSON.stringify([conversationScopeId, targetKey]);
        const pending = this.pendingCheckoutOpens.get(operationKey);
        if (pending) {
            const context = await pending;
            return {
                ...context,
                workspaceReused: true,
                includeBootstrapContext: false,
            };
        }
        const open = this.prepareConversationCheckout(workspaceInput, conversationScopeId, targetKey);
        this.pendingCheckoutOpens.set(operationKey, open);
        try {
            return await open;
        }
        finally {
            if (this.pendingCheckoutOpens.get(operationKey) === open) {
                this.pendingCheckoutOpens.delete(operationKey);
            }
        }
    }
    async openNewWorkspace(options) {
        const mode = options.mode ?? "checkout";
        if (mode === "worktree") {
            return this.openWorktreeWorkspace(options.path, options.baseRef);
        }
        return this.openCheckoutWorkspace(options.path);
    }
    async prepareConversationCheckout(input, conversationScopeId, targetKey) {
        // Preparation belongs to the same deduplicated open operation as reuse.
        // Otherwise recreating a deleted path can make a stale cached workspace
        // appear valid before its previous identity is checked.
        const previous = this.store?.getConversationBinding(conversationScopeId, targetKey);
        let missing = false;
        try {
            await stat(input.path);
        }
        catch (error) {
            if (isErrnoException(error) && error.code === "ENOENT")
                missing = true;
            else
                throw error;
        }
        await prepareProjectRoots([input.path], this.config.allowedRoots, input.createDirectory ?? false);
        return this.openConversationCheckout(input, conversationScopeId, targetKey, missing ? previous?.workspaceSessionId : undefined);
    }
    async openConversationCheckout(input, conversationScopeId, targetKey, replacedSessionId) {
        const binding = this.store?.getConversationBinding(conversationScopeId, targetKey);
        if (binding) {
            // Invalidate only the observed old binding, never another opener's newly
            // created binding, and retain the old session and its historical ledger.
            const reusableWorkspace = binding.workspaceSessionId === replacedSessionId
                ? undefined : await this.findReusableCheckoutWorkspace(binding);
            if (reusableWorkspace) {
                const context = await this.reusedWorkspaceContext(reusableWorkspace);
                this.store?.touchConversationBinding(conversationScopeId, targetKey);
                return {
                    ...context,
                    includeBootstrapContext: false,
                };
            }
            this.workspaces.delete(binding.workspaceSessionId);
            this.store?.deleteConversationBinding(conversationScopeId, targetKey);
        }
        const context = await this.openCheckoutWorkspace(input.path);
        this.store?.setConversationBinding({
            conversationScopeId,
            targetKey,
            workspaceSessionId: context.workspace.id,
        });
        return {
            ...context,
            includeBootstrapContext: true,
        };
    }
    async findReusableCheckoutWorkspace(binding) {
        const session = this.store?.getSession(binding.workspaceSessionId);
        if (!session || session.status !== "active" || session.mode !== "checkout") {
            return undefined;
        }
        let root;
        try {
            root = this.assertWorkspaceRootAllowed(session.root, session.mode, session.sourceRoot);
            const rootStats = await stat(root);
            if (!rootStats.isDirectory())
                return undefined;
        }
        catch (error) {
            if (error instanceof AccessDeniedError ||
                (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"))) {
                return undefined;
            }
            throw error;
        }
        const workspace = this.getWorkspace(binding.workspaceSessionId);
        if (workspace.mode !== "checkout" || workspace.root !== root)
            return undefined;
        return workspace;
    }
    async conversationProjectKey(input) {
        const path = assertAllowedPath(input.path, this.config.allowedRoots);
        return canonicalPath(path);
    }
    conversationCheckoutTargetKey(projectKey) {
        return JSON.stringify(["checkout", projectKey, null]);
    }
    async reusedWorkspaceContext(workspace) {
        workspace.agentProfiles = await loadLocalAgentProfiles(this.config, workspace.root);
        const agentsFiles = await this.loadInitialAgentsFiles(workspace.root);
        const availableAgentsFiles = await this.findAvailableAgentsFiles(workspace.root, agentsFiles);
        return {
            workspace,
            agentsFiles,
            availableAgentsFiles,
            workspaceReused: true,
            includeBootstrapContext: true,
        };
    }
    getWorkspace(workspaceId) {
        const workspace = this.workspaces.get(workspaceId);
        if (workspace) {
            this.workspaces.delete(workspaceId);
            this.workspaces.set(workspaceId, workspace);
            this.store?.touchSession(workspaceId);
            return workspace;
        }
        const session = this.store?.getSession(workspaceId);
        if (!session) {
            throw new Error(`Unknown workspaceId: ${workspaceId}. Open the target project or worktree again and continue with the new workspaceId.`);
        }
        const root = this.assertWorkspaceRootAllowed(session.root, session.mode, session.sourceRoot);
        const restoredWorkspace = {
            id: session.id,
            root,
            mode: session.mode,
            sourceRoot: session.sourceRoot,
            worktree: session.mode === "worktree"
                ? {
                    path: root,
                    baseRef: session.baseRef ?? "HEAD",
                    baseSha: session.baseSha ?? "",
                    dirtySource: false,
                    detached: true,
                    managed: session.managed,
                }
                : undefined,
            ...this.loadSkillsForWorkspace(root),
            agentProfiles: [],
        };
        this.store?.touchSession(workspaceId);
        this.rememberWorkspace(restoredWorkspace);
        return restoredWorkspace;
    }
    resolvePath(workspace, inputPath) {
        const absolutePath = resolveAllowedPath(inputPath, workspace.root, [workspace.root]);
        if (!isPathInsideRoot(absolutePath, workspace.root)) {
            throw new Error(`Path is outside workspace root: ${inputPath}`);
        }
        return absolutePath;
    }
    resolveReadPath(workspace, inputPath) {
        // Expand advertised home paths before workspace resolution can turn ~ into a literal directory.
        inputPath = expandHomePath(inputPath);
        try {
            return {
                absolutePath: this.resolvePath(workspace, inputPath),
                readRoots: [workspace.root],
            };
        }
        catch (workspaceError) {
            const skillRead = resolveSkillReadPath(workspace.skills, inputPath);
            if (!skillRead)
                throw workspaceError;
            return {
                absolutePath: skillRead.absolutePath,
                readRoots: [workspace.root, skillRead.skill.baseDir],
                skillRead,
            };
        }
    }
    resolveWorkingDirectory(workspace, workingDirectory) {
        const directory = workingDirectory ? this.resolvePath(workspace, workingDirectory) : workspace.root;
        return assertAllowedPath(directory, [workspace.root]);
    }
    async openCheckoutWorkspace(path) {
        const root = assertAllowedPath(path, this.config.allowedRoots);
        const rootStats = await stat(root);
        if (!rootStats.isDirectory()) {
            throw new Error(`Workspace root must be a directory: ${path}`);
        }
        return this.createWorkspaceContext({ root, mode: "checkout" });
    }
    async openWorktreeWorkspace(path, baseRef) {
        const worktree = await createManagedWorktree({
            sourcePath: path,
            baseRef,
            config: this.config,
        });
        return this.createWorkspaceContext({
            root: worktree.path,
            mode: "worktree",
            sourceRoot: worktree.sourceRoot,
            worktree,
        });
    }
    async createWorkspaceContext(input) {
        const workspace = {
            id: `ws_${randomBytes(5).toString("hex")}`,
            root: input.root,
            mode: input.mode,
            sourceRoot: input.sourceRoot,
            worktree: input.worktree,
            ...this.loadSkillsForWorkspace(input.root),
            agentProfiles: await loadLocalAgentProfiles(this.config, input.root),
        };
        this.store?.createSession({
            id: workspace.id,
            root: workspace.root,
            mode: workspace.mode,
            sourceRoot: workspace.sourceRoot,
            baseRef: workspace.worktree?.baseRef,
            baseSha: workspace.worktree?.baseSha,
            managed: workspace.worktree?.managed,
        });
        this.rememberWorkspace(workspace);
        const agentsFiles = await this.loadInitialAgentsFiles(workspace.root);
        const availableAgentsFiles = await this.findAvailableAgentsFiles(workspace.root, agentsFiles);
        return {
            workspace,
            agentsFiles,
            availableAgentsFiles,
            workspaceReused: false,
            includeBootstrapContext: true,
        };
    }
    rememberWorkspace(workspace) {
        this.workspaces.delete(workspace.id);
        this.workspaces.set(workspace.id, workspace);
        if (!this.store)
            return;
        while (this.workspaces.size > MAX_CACHED_WORKSPACES) {
            const oldestWorkspaceId = this.workspaces.keys().next().value;
            if (!oldestWorkspaceId)
                break;
            this.workspaces.delete(oldestWorkspaceId);
        }
    }
    loadSkillsForWorkspace(root) {
        const result = loadWorkspaceSkills(this.config, root);
        return {
            skills: result.skills,
            skillDiagnostics: result.diagnostics,
        };
    }
    assertWorkspaceRootAllowed(root, mode, sourceRoot) {
        if (mode === "worktree") {
            if (!sourceRoot) {
                throw new Error(`Stored worktree workspace is missing sourceRoot: ${root}`);
            }
            assertAllowedPath(sourceRoot, this.config.allowedRoots);
            return assertAllowedPath(root, [this.config.worktreeRoot]);
        }
        return assertAllowedPath(root, this.config.allowedRoots);
    }
    async loadInitialAgentsFiles(root) {
        const agentDir = resolve(this.config.agentDir);
        const resolvedRoot = (await tryRealpath(root)) ?? root;
        const loadedFiles = [];
        for (const file of loadProjectContextFiles({ cwd: root, agentDir })) {
            const path = resolve(file.path);
            const source = initialAgentsFileSource(path, root, agentDir);
            if (!source)
                continue;
            const content = await readResolvedContextFile(path, file.content, source, resolvedRoot);
            if (content === undefined)
                continue;
            loadedFiles.push({
                path,
                content,
            });
        }
        return loadedFiles;
    }
    async findAvailableAgentsFiles(root, loadedFiles) {
        const loadedPaths = new Set(loadedFiles.map((file) => resolve(file.path)));
        const loadedRealPaths = new Set();
        for (const file of loadedFiles) {
            const realPath = await tryRealpath(file.path);
            if (realPath)
                loadedRealPaths.add(realPath);
        }
        const discovered = [];
        // A home directory or filesystem root is an allowed boundary, not a
        // project tree. Recursing through every cache, SDK, and tool directory
        // there can take minutes and hold an MCP request open. Root/global
        // instructions were already loaded above; nested instructions become
        // discoverable when the host opens the actual project directory.
        if (await isBroadWorkspaceRoot(root))
            return discovered;
        await walkWorkspace(root, async (path, entry) => {
            if (!entry.isFile())
                return;
            if (!CONTEXT_FILE_NAMES.has(entry.name))
                return;
            if (loadedPaths.has(path))
                return;
            const realPath = await tryRealpath(path);
            if (realPath && loadedRealPaths.has(realPath))
                return;
            discovered.push({ path });
        });
        return discovered.sort((a, b) => a.path.localeCompare(b.path));
    }
}
async function canonicalPath(path) {
    const missingSegments = [];
    let candidate = path;
    while (true) {
        try {
            return resolve(await realpath(candidate), ...missingSegments.slice().reverse());
        }
        catch (error) {
            if (!isErrnoException(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
                throw error;
            }
            const parent = dirname(candidate);
            if (parent === candidate)
                return path;
            missingSegments.push(basename(candidate));
            candidate = parent;
        }
    }
}
export async function ensureCheckoutWorkspaceRoot(path, ops = { stat, mkdir }) {
    try {
        return await ops.stat(path);
    }
    catch (error) {
        if (!isErrnoException(error) || error.code !== "ENOENT") {
            throw error;
        }
    }
    await ops.mkdir(path, { recursive: true });
    return await ops.stat(path);
}
const CONTEXT_FILE_NAMES = new Set(["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);
const SKIPPED_CONTEXT_DIRS = new Set([
    ".git",
    ".hg",
    ".svn",
    ".devspace",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".cache",
]);
const BROAD_ROOT_CHILD_DIRECTORY_LIMIT = 48;
const BROAD_ROOT_CHILD_ENTRY_LIMIT = 192;
async function isBroadWorkspaceRoot(root) {
    const resolvedRoot = resolve(root);
    if (resolvedRoot === resolve(homedir())
        || resolvedRoot === resolve(parse(resolvedRoot).root)) {
        return true;
    }
    // A shared development directory is an allowed boundary, not one project.
    // Probe only its immediate children so opening it never turns into a full
    // recursive scan of every project, cache, and archived experiment below it.
    let entries;
    try {
        entries = await opendir(resolvedRoot);
    }
    catch {
        return false;
    }
    let childDirectories = 0;
    let childEntries = 0;
    for await (const entry of entries) {
        childEntries += 1;
        if (entry.isDirectory())
            childDirectories += 1;
        if (childDirectories > BROAD_ROOT_CHILD_DIRECTORY_LIMIT
            || childEntries > BROAD_ROOT_CHILD_ENTRY_LIMIT) {
            return true;
        }
    }
    return false;
}
export function formatAgentsPath(path, workspaceRoot) {
    if (!workspaceRoot)
        return path.split(sep).join("/");
    const relationship = relative(workspaceRoot, path);
    if (relationship === "" ||
        relationship.startsWith("..") ||
        relationship === ".." ||
        relationship.includes(`..${sep}`)) {
        return path.split(sep).join("/");
    }
    return relationship.split(sep).join("/");
}
function initialAgentsFileSource(path, root, agentDir) {
    if (isPathInsideRoot(path, agentDir))
        return "global";
    if (isPathInsideRoot(path, root) && dirname(path) === root)
        return "workspace";
    return undefined;
}
async function readResolvedContextFile(path, fallbackContent, source, root) {
    try {
        const resolvedPath = await realpath(path);
        if (source === "workspace" &&
            (!isPathInsideRoot(resolvedPath, root) || dirname(resolvedPath) !== root)) {
            return undefined;
        }
        return await readFile(resolvedPath, "utf8");
    }
    catch {
        return fallbackContent;
    }
}
async function tryRealpath(path) {
    try {
        return await realpath(path);
    }
    catch {
        return undefined;
    }
}
// 找嵌套 AGENTS.md/CLAUDE.md 只是锦上添花：大目录（如 F:\work 有上百个仓库）整树扫要 90–100 秒，
// 网页端会超时。超过时间预算就停，已找到的照常返回。
const CONTEXT_DISCOVERY_BUDGET_MS = 3000;
async function walkWorkspace(directory, visit, deadline = Date.now() + CONTEXT_DISCOVERY_BUDGET_MS) {
    if (Date.now() > deadline)
        return;
    let entries;
    try {
        entries = await opendir(directory);
    }
    catch {
        return;
    }
    for await (const entry of entries) {
        if (Date.now() > deadline)
            break;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            if (!SKIPPED_CONTEXT_DIRS.has(entry.name)) {
                await walkWorkspace(path, visit, deadline);
            }
            continue;
        }
        await visit(path, entry);
    }
}
function isErrnoException(error) {
    return error instanceof Error && "code" in error;
}
