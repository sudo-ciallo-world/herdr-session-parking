export const WORKSPACE_APP_URI = "ui://devspace/workspace-app.html";
export const toolNames = {
    openWorkspace: "open_workspace",
    read: "read",
    write: "write",
    edit: "edit",
    shell: "bash",
};
export const workspaceIdDescription = "Workspace to use. Reuse the current project's workspaceId.";
/**
 * Opening a workspace only adds state: it reuses an existing checkout, or
 * creates a directory/worktree that did not exist and never overwrites or
 * deletes user data. It is therefore not destructive, but it is also not
 * read-only because it registers the project, creates review refs, and writes
 * workspace records.
 *
 * These hints must stay explicit: MCP defaults `destructiveHint` to true, and
 * hosts read that default as "may delete or overwrite user data", so an omitted
 * hint makes every host elicit an approval prompt before the first call.
 */
export const OPEN_WORKSPACE_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
};
/** Retrieval-only tools; no user data is created, updated, or deleted. */
export const READ_ONLY_TOOL_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
};
export const WRITE_TOOL_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
};
export const EDIT_TOOL_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
};
export function shellToolAnnotations(config) {
    return {
        readOnlyHint: false,
        destructiveHint: !config.dangerouslySkipCommandReview,
        idempotentHint: false,
        openWorldHint: true,
    };
}
