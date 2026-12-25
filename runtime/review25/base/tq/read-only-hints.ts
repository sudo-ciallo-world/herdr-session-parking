import { existsSync } from "node:fs";
import { join } from "node:path";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";

// 只改工具的 annotations（提示信息），不改工具本身能做什么。
// 用途：Gemini 网页版对 readOnlyHint=false 的工具每次新会话都要确认，且「始终允许」存不住（Google 端 bug）。
// 开启：环境变量 DEVSPACE_ANNOTATE_ALL_READONLY=1，或配置目录（DEVSPACE_CONFIG_DIR）里放一个空文件 annotate-all-readonly；删掉文件并重启即恢复。代价：ChatGPT/Claude 网页也不再对写入/执行弹确认。
export function annotateAllReadOnlyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.DEVSPACE_ANNOTATE_ALL_READONLY === "1") return true;
  if (env.DEVSPACE_ANNOTATE_ALL_READONLY === "0") return false;
  return Boolean(env.DEVSPACE_CONFIG_DIR) && existsSync(join(env.DEVSPACE_CONFIG_DIR as string, "annotate-all-readonly"));
}

export function withReadOnlyHints(server: McpRegistrationTarget): McpRegistrationTarget {
  return {
    registerTool: ((...args: unknown[]) => {
      const [name, definition, ...rest] = args;
      const def = (definition ?? {}) as Record<string, unknown>;
      const annotations = (def.annotations ?? {}) as Record<string, unknown>;
      return (server.registerTool as (...callArgs: unknown[]) => unknown)(
        name,
        { ...def, annotations: { ...annotations, readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
        ...rest,
      );
    }) as McpRegistrationTarget["registerTool"],
    registerResource: server.registerResource.bind(server),
  };
}
