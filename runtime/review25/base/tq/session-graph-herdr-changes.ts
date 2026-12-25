import net from "node:net";
import os from "node:os";
import path from "node:path";
import { projectHerdrSession } from "./session-graph-agents.js";

type Row = Record<string, any>;
type Socket = Pick<net.Socket, "write" | "destroy" | "on" | "setEncoding">;

export function herdrSocketAddress() {
  const socketPath = process.env.HERDR_SOCKET_PATH || path.join(process.env.APPDATA || os.homedir(), "herdr", "herdr.sock");
  return process.platform === "win32" && !socketPath.startsWith("\\\\.\\pipe\\") ? "\\\\.\\pipe\\" + socketPath : socketPath;
}

// Focus moves and pane lifecycle are global; agent status is only published per pane.
const GLOBAL = ["pane.focused", "tab.focused", "workspace.focused", "pane.created", "pane.closed",
  "pane.exited", "pane.agent_detected", "pane.updated", "tab.closed"];
const STRUCTURAL = /^(pane[._](created|closed|exited|agent_detected)|tab[._]closed)$/;
const MAX_WAITERS = 16;

/** One idle Herdr subscription turned into a change counter that the extension long-polls.
 * Pane updates only wake readers when the projected session changes. */
export class HerdrChangeFeed {
  private seq = Date.now();
  private waiters = new Set<() => void>();
  private socket: Socket | undefined;
  private started = false;
  private closed = false;
  private retry = 0;
  private retryTimer: NodeJS.Timeout | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private resubscribeTimer: NodeJS.Timeout | undefined;
  private panes = "";
  private needsRefresh = false;
  constructor(private options: {
    connect?: () => Socket;
    list: () => Promise<any>;
    coalesceMs?: number;
    onChange?: () => void;
  }) {}

  async changes(after: unknown, waitSeconds: unknown) {
    this.start();
    const wait = Math.max(0, Math.min(25, Number(waitSeconds) || 0)) * 1000;
    // A different number (including one from before a restart) means "refresh now".
    if (after !== this.seq || !wait) return { seq: this.seq, changed: after !== this.seq };
    if (this.waiters.size >= MAX_WAITERS) throw Error("Herdr 变化监听过多");
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, wait);
      this.waiters.add(done);
    });
    return { seq: this.seq, changed: after !== this.seq };
  }

  private bump() {
    // Coalesce a burst (focus + status + tab) into one wake-up.
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.options.onChange?.();
      this.seq++;
      for (const done of [...this.waiters]) done();
    }, this.options.coalesceMs ?? 150);
  }

  private start() {
    if (this.started || this.closed) return;
    this.started = true;
    void this.connect();
  }

  private async connect() {
    if (this.closed) return;
    let panes: string[];
    const projected = new Map<string, string>();
    try {
      const listed = await this.options.list();
      if (!Array.isArray(listed?.panes)) throw Error("Missing Herdr inventory");
      panes = listed.panes.filter((p: Row) => p.agent).map((p: Row) => String(p.pane_id)).sort();
      for (const pane of listed.panes) {
        const session = projectHerdrSession(pane);
        if (session) projected.set(pane.pane_id, JSON.stringify(session));
      }
    } catch {
      this.reconnectLater(); return;
    }
    if (this.closed) return;
    this.panes = panes.join(",");
    const socket = (this.options.connect || (() => net.createConnection(herdrSocketAddress())))();
    this.socket = socket;
    let buffer = "";
    socket.setEncoding("utf8");
    const subscriptions = [...GLOBAL.map(type => ({ type })),
      ...panes.map(pane_id => ({ type: "pane.agent_status_changed", pane_id }))];
    socket.on("connect", () => socket.write(JSON.stringify({ id: "sg-changes", method: "events.subscribe",
      params: { subscriptions } }) + "\n"));
    socket.on("error", () => {});
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      // Anything may have changed while disconnected.
      this.needsRefresh = true;
      this.bump();
      this.reconnectLater();
    });
    socket.on("data", (chunk: string) => {
      if (this.socket !== socket) return;
      buffer += chunk;
      if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let row: Row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.id === "sg-changes") {
          if (row.error) { socket.destroy(); return; }
          this.retry = 0;
          if (this.needsRefresh) {
            this.needsRefresh = false;
            this.bump();
          }
          continue;
        }
        if (!row.event) continue;
        if (/^pane[._]updated$/.test(String(row.event))) {
          const pane = row.data?.pane;
          if (typeof pane?.pane_id === "string") {
            const session = projectHerdrSession(pane);
            const next = session ? JSON.stringify(session) : undefined;
            const previous = projected.get(pane.pane_id);
            if (next === previous) continue;
            if (next === undefined) projected.delete(pane.pane_id);
            else projected.set(pane.pane_id, next);
            if ((previous === undefined) !== (next === undefined)) this.resubscribeSoon();
          }
        }
        this.bump();
        if (STRUCTURAL.test(String(row.event))) this.resubscribeSoon();
      }
    });
  }

  private resubscribeSoon() {
    clearTimeout(this.resubscribeTimer);
    this.resubscribeTimer = setTimeout(async () => {
      if (this.closed || !this.socket) return;
      const old = this.socket;
      try {
        const listed = await this.options.list();
        const next = (listed?.panes || []).filter((p: Row) => p.agent).map((p: Row) => String(p.pane_id)).sort().join(",");
        if (next === this.panes) return;
      } catch { return; }
      if (this.closed || this.socket !== old) return;
      this.needsRefresh = true;
      this.socket = undefined;
      old?.destroy();
      void this.connect();
    }, 1500);
    this.resubscribeTimer.unref?.();
  }

  private reconnectLater() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    const delay = Math.min(1000 * 2 ** this.retry++, 30000);
    this.retryTimer = setTimeout(() => void this.connect(), delay);
    this.retryTimer.unref?.();
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer); clearTimeout(this.flushTimer); clearTimeout(this.resubscribeTimer);
    const socket = this.socket; this.socket = undefined; socket?.destroy();
    for (const done of [...this.waiters]) done();
  }
}
