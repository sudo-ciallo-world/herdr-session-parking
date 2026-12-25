import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
export function normalizeWslPath(path) {
    const match = /^\\\\(?:\?\\UNC\\)?(?:wsl\.localhost|wsl\$)\\([^\\]+)(.*)$/i.exec(win32.normalize(path));
    if (!match)
        return undefined;
    return `\\\\wsl.localhost\\${match[1].toLowerCase()}${match[2]}`;
}
export function canonicalPathIdentity(path) {
    return process.platform === "win32" ? normalizeWslPath(path) ?? path.toLowerCase() : path;
}
export class AccessDeniedError extends Error {
    constructor(message) {
        super(message);
        this.name = "AccessDeniedError";
    }
}
export function expandHomePath(path) {
    if (path === "~")
        return homedir();
    if (path.startsWith("~/") || path.startsWith("~\\")) {
        return resolve(homedir(), path.slice(2));
    }
    return path;
}
export function isPathInsideRoot(path, root) {
    const resolvedPath = resolve(expandHomePath(path));
    const resolvedRoot = resolve(expandHomePath(root));
    if (process.platform === "win32") {
        const wslPath = normalizeWslPath(resolvedPath);
        const wslRoot = normalizeWslPath(resolvedRoot);
        if (wslPath || wslRoot) {
            if (!wslPath || !wslRoot)
                return false;
            return wslPath === wslRoot || wslPath.startsWith(`${wslRoot.replace(/\\$/, "")}\\`);
        }
    }
    const relationship = relative(resolvedRoot, resolvedPath);
    return (relationship === "" ||
        (!isAbsolute(relationship) &&
            !relationship.startsWith("..") &&
            relationship !== ".." &&
            !relationship.includes(`..${sep}`)));
}
export function assertAllowedPath(path, allowedRoots) {
    const resolvedPath = resolve(expandHomePath(path));
    if (allowedRoots.some((root) => isPathInsideRoot(resolvedPath, root))) {
        return resolvedPath;
    }
    throw new AccessDeniedError(`Path is outside allowed roots: ${path}`);
}
export function resolveAllowedPath(inputPath, cwd, allowedRoots) {
    const absolutePath = resolve(cwd, inputPath);
    return assertAllowedPath(absolutePath, allowedRoots);
}
