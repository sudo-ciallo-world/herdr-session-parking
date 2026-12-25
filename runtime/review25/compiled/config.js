import { resolve } from "node:path";
import { expandHomePath } from "./roots.js";
import { devspaceAgentsDir, devspaceSkillsDir, loadDevspaceFiles } from "./user-config.js";
export function loadConfig(env = process.env) {
    const files = loadDevspaceFiles(env);
    const stored = files.config;
    const host = stored.server.host;
    const port = stored.server.port;
    const publicBaseUrl = parsePublicBaseUrl(stored.server.publicBaseUrl ?? localPublicBaseUrl(host, port));
    const derivedAllowedHosts = [
        "localhost",
        "127.0.0.1",
        "::1",
        host,
        new URL(publicBaseUrl).hostname,
        ...stored.server.allowedHosts,
    ];
    return {
        configDir: files.dir,
        host,
        port,
        oauth: {
            resourceAliases: stored.oauth.resourceAliases,
            ownerToken: parseRequiredSecret(env.DEVSPACE_OAUTH_OWNER_TOKEN ?? files.auth.ownerToken),
            accessTokenTtlSeconds: stored.oauth.accessTokenTtlSeconds,
            refreshTokenTtlSeconds: stored.oauth.refreshTokenTtlSeconds,
            scopes: stored.oauth.scopes,
            allowedRedirectHosts: stored.oauth.allowedRedirectHosts,
        },
        allowedRoots: normalizePaths(stored.workspaces.allowedRoots, [process.cwd()]),
        allowedHosts: normalizeAllowedHosts(derivedAllowedHosts),
        publicBaseUrl,
        toolMode: stored.tools.mode,
        toolsReadOnly: stored.tools.readOnly,
        dangerouslySkipCommandReview: stored.tools.dangerouslySkipCommandReview,
        uiEnabled: stored.ui.enabled,
        console: stored.console,
        stateDir: normalizePath(stored.storage.stateDir),
        worktreeRoot: normalizePath(stored.workspaces.worktreeRoot),
        artifactsEnabled: stored.artifacts.enabled,
        artifactMaxFileBytes: stored.artifacts.maxFileBytes,
        skillsEnabled: stored.skills.enabled,
        skillPaths: stored.skills.paths,
        devspaceSkillsDir: devspaceSkillsDir(env),
        devspaceAgentsDir: devspaceAgentsDir(env),
        subagents: stored.subagents,
        agentDir: normalizePath(stored.skills.agentDir),
        logging: {
            ...stored.logging,
            trustProxy: stored.server.trustProxy,
        },
    };
}
function normalizePaths(paths, fallback = []) {
    return (paths.length > 0 ? paths : fallback).map(normalizePath);
}
function normalizePath(path) {
    return resolve(expandHomePath(path));
}
function normalizeAllowedHosts(hosts) {
    if (hosts.includes("*"))
        return ["*"];
    return Array.from(new Set(hosts.map((host) => host.trim()).filter(Boolean)));
}
function parseRequiredSecret(value) {
    const secret = value?.trim();
    if (!secret) {
        throw new Error("OAuth owner token is required. Run: devspace init");
    }
    if (secret.length < 16) {
        throw new Error("OAuth owner token must be at least 16 characters long.");
    }
    return secret;
}
function parsePublicBaseUrl(value) {
    const parsed = new URL(value);
    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    return parsed.toString().replace(/\/$/, "");
}
function localPublicBaseUrl(host, port) {
    const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const formattedHost = publicHost.includes(":") && !publicHost.startsWith("[")
        ? `[${publicHost}]`
        : publicHost;
    return `http://${formattedHost}:${port}`;
}
