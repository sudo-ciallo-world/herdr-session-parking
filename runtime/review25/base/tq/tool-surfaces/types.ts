import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProcessSessionManager } from "../process-sessions.js";
import type { ServerConfig } from "../config.js";
import type { WorkspaceRegistry } from "../workspaces.js";

export const WORKSPACE_APP_URI = "ui://devspace/workspace-app.html";

export const toolNames = {
  openWorkspace: "open_workspace",
  read: "read",
  write: "write",
  edit: "edit",
  shell: "bash",
} as const;

export const workspaceIdDescription =
  "Workspace to use. Reuse the current project's workspaceId.";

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

export function shellToolAnnotations(
  config: Pick<ServerConfig, "dangerouslySkipCommandReview">,
) {
  return {
    readOnlyHint: false,
    destructiveHint: !config.dangerouslySkipCommandReview,
    idempotentHint: false,
    openWorldHint: true,
  };
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolLogFields {
  tool: string;
  workspaceId?: string;
  path?: string;
  workingDirectory?: string;
  command?: string;
  commandLength?: number;
  success: boolean;
  durationMs: number;
  error?: string;
}

export interface DiffStats {
  additions: number;
  removals: number;
}

export interface ToolDefinitionMeta extends Record<string, unknown> {
  ui: {
    resourceUri: string;
    visibility: ["model"];
  };
}

export type EmptyToolDefinitionMeta = Record<string, unknown> & {
  "ui/resourceUri"?: string;
};

export interface ToolWidgetDescriptorMeta {
  _meta: ToolDefinitionMeta | EmptyToolDefinitionMeta;
}

export interface ToolRegistrationContext {
  server: Pick<McpServer, "registerTool" | "registerResource">;
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  processSessions: ProcessSessionManager;
}

export interface ToolInstructionContext {
  agents: string;
  skills: string;
}

export interface ToolSurface {
  register(context: ToolRegistrationContext): void;
  instructions(context: ToolInstructionContext): string;
}
