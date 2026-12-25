import fs from "node:fs";
import path from "node:path";

export default function (pi: any) {
  pi.on("input", () => ({ action: "handled" }));
  const record = async (ctx: any) => {
    const manager = ctx.sessionManager;
    const file = manager.getSessionFile();
    const picker = await manager.constructor.listForPicker(
      ctx.cwd, path.dirname(file), undefined, "cwd");
    const state = {
      file, id: manager.getSessionId(), exists: fs.existsSync(file),
      entries: manager.getEntries(),
      picker: picker.map((item: any) => ({ id: item.id, path: item.path, title: item.title })),
    };
    fs.writeFileSync(path.join(ctx.cwd, "review-state.json"), JSON.stringify(state));
  };
  pi.registerCommand("review-record", { description: "TEST ONLY: record local session state",
    handler: async (_args: string, ctx: any) => { await record(ctx); } });
  pi.registerCommand("review-aborted", { description: "TEST ONLY: append an interrupted-turn fixture",
    handler: async (_args: string, ctx: any) => {
      ctx.sessionManager.appendMessage({
        role: "user", content: [{ type: "text", text: "TEST fixture, no model request." }],
        timestamp: Date.now(),
      });
      ctx.sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "TEST aborted fixture: background task, running shell, 2 shells." }],
        api: "openai-completions", provider: "sub2api", model: "deepseek-v4-flash",
        stopReason: "aborted", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      await ctx.sessionManager.flush();
      await record(ctx);
    } });
}
