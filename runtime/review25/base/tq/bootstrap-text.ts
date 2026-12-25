// 首次 open_workspace 时写进「给模型看的文字」的本地上下文：共享规则正文、Skill 用途和路径、本机 MCP 名字。
// 背景：Gemini 网页只读 content 文字、不读 structuredContent，原来文字里只有文件名，规则正文和 Skill 路径都看不到。
// 规则文件每次运行时现读（按修改时间缓存），本地规则更新后网页端下一个新对话就拿到新版本，不复制副本。
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type CacheEntry = { mtimeMs: number; size: number; value: string };
const cache = new Map<string, CacheEntry>();

function readCached(filePath: string, transform: (raw: string) => string): string | undefined {
  try {
    const stat = statSync(filePath);
    const hit = cache.get(filePath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
    const value = transform(readFileSync(filePath, "utf8"));
    cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    return value;
  } catch {
    return undefined;
  }
}

function agentsHome(): string {
  return process.env.DEVSPACE_SHARED_RULES_DIR || join(homedir(), ".agents");
}

export function sharedRuleFiles(): string[] {
  const dir = agentsHome();
  return [join(dir, "nightinputlock-agent-policy.md"), join(dir, "shared-agent-rules.md")];
}

export function sharedRulesText(): string | undefined {
  const parts: string[] = [];
  for (const file of sharedRuleFiles()) {
    const body = readCached(file, (raw) => raw.trim());
    if (body) parts.push(`<rules file="${file.replace(/\\/g, "/")}">\n${body}\n</rules>`);
  }
  if (parts.length === 0) return undefined;
  return [
    "User's local agent rules (the same rules every local CLI agent on this machine follows; read live from disk). Follow them for all work done through these tools:",
    ...parts,
  ].join("\n");
}

function oneLine(text: string | undefined, max = 160): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function skillsText(skills: Array<{ name: string; description?: string; path: string }>): string | undefined {
  if (skills.length === 0) return undefined;
  return [
    "Available skills (read the SKILL.md at the path before doing a matching task):",
    ...skills.map((skill) => `- ${skill.name}: ${oneLine(skill.description)} [${skill.path}]`),
  ].join("\n");
}

function codexMcpNames(raw: string): string[] {
  const names = new Set<string>();
  for (const match of raw.matchAll(/^\[mcp_servers\.([^.\]\s]+)\]\s*$/gm)) names.add(match[1].replace(/^['"]|['"]$/g, ""));
  return [...names];
}

function claudeMcpNames(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
    return Object.keys(parsed.mcpServers ?? {});
  } catch {
    return [];
  }
}

export function localMcpText(): string | undefined {
  const home = homedir();
  const codex = readCached(join(home, ".codex", "config.toml"), (raw) => codexMcpNames(raw).join(","))?.split(",").filter(Boolean) ?? [];
  const claude = readCached(join(home, ".claude.json"), (raw) => claudeMcpNames(raw).join(","))?.split(",").filter(Boolean) ?? [];
  const all = [...new Set([...claude, ...codex])].sort();
  if (all.length === 0) return undefined;
  return [
    `Local MCP servers configured for the user's CLI agents (names only; you cannot call them directly here — use exec_command with the matching CLI, or hand the task to a local agent): ${all.join(", ")}`,
  ].join("\n");
}
