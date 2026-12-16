"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.HerdrChangeFeed = void 0;
exports.herdrSocketAddress = herdrSocketAddress;
const node_net_1 = __importDefault(require("node:net"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
function herdrSocketAddress() {
    const socketPath = process.env.HERDR_SOCKET_PATH || node_path_1.default.join(process.env.APPDATA || node_os_1.default.homedir(), "herdr", "herdr.sock");
    return process.platform === "win32" && !socketPath.startsWith("\\\\.\\pipe\\") ? "\\\\.\\pipe\\" + socketPath : socketPath;
}
// Focus moves and pane lifecycle are global; agent status is only published per pane.
const GLOBAL = ["pane.focused", "tab.focused", "workspace.focused", "pane.created", "pane.closed",
    "pane.exited", "pane.agent_detected", "pane.updated", "tab.closed"];
const STRUCTURAL = /^(pane[._](created|closed|exited|agent_detected)|tab[._]closed)$/;
const MAX_WAITERS = 16;
/** One idle Herdr subscription turned into a change counter that the extension long-polls.
 * Idle cost is one open pipe; nothing is polled. Events only say "look again", never what changed. */
class HerdrChangeFeed {
    options;
    seq = Date.now();
    waiters = new Set();
    socket;
    started = false;
    closed = false;
    retry = 0;
    retryTimer;
    flushTimer;
    resubscribeTimer;
    panes = "";
    constructor(options) {
        this.options = options;
    }
    async changes(after, waitSeconds) {
        this.start();
        const wait = Math.max(0, Math.min(25, Number(waitSeconds) || 0)) * 1000;
        // A different number (including one from before a restart) means "refresh now".
        if (after !== this.seq || !wait)
            return { seq: this.seq, changed: after !== this.seq };
        if (this.waiters.size >= MAX_WAITERS)
            throw Error("Herdr 变化监听过多");
        await new Promise(resolve => {
            const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
            const timer = setTimeout(done, wait);
            this.waiters.add(done);
        });
        return { seq: this.seq, changed: after !== this.seq };
    }
    bump() {
        this.seq++;
        // Coalesce a burst (focus + status + tab) into one wake-up.
        if (this.flushTimer)
            return;
        this.flushTimer = setTimeout(() => {
            this.flushTimer = undefined;
            for (const done of [...this.waiters])
                done();
        }, this.options.coalesceMs ?? 150);
    }
    start() {
        if (this.started || this.closed)
            return;
        this.started = true;
        void this.connect();
    }
    async connect() {
        if (this.closed)
            return;
        let panes = [];
        try {
            const listed = await this.options.list();
            panes = (listed?.panes || []).filter((p) => p.agent).map((p) => String(p.pane_id)).sort();
        }
        catch {
            this.reconnectLater();
            return;
        }
        if (this.closed)
            return;
        this.panes = panes.join(",");
        const socket = (this.options.connect || (() => node_net_1.default.createConnection(herdrSocketAddress())))();
        this.socket = socket;
        let buffer = "";
        socket.setEncoding("utf8");
        const subscriptions = [...GLOBAL.map(type => ({ type })),
            ...panes.map(pane_id => ({ type: "pane.agent_status_changed", pane_id }))];
        socket.on("connect", () => socket.write(JSON.stringify({ id: "sg-changes", method: "events.subscribe",
            params: { subscriptions } }) + "\n"));
        socket.on("error", () => { });
        socket.on("close", () => {
            if (this.socket !== socket)
                return;
            this.socket = undefined;
            // Anything may have changed while disconnected.
            this.bump();
            this.reconnectLater();
        });
        socket.on("data", (chunk) => {
            buffer += chunk;
            if (buffer.length > 1024 * 1024) {
                socket.destroy();
                return;
            }
            let end;
            while ((end = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                let row;
                try {
                    row = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (row.id === "sg-changes") {
                    if (row.error)
                        socket.destroy();
                    else
                        this.retry = 0;
                    continue;
                }
                if (!row.event)
                    continue;
                this.bump();
                if (STRUCTURAL.test(String(row.event)))
                    this.resubscribeSoon();
            }
        });
    }
    resubscribeSoon() {
        clearTimeout(this.resubscribeTimer);
        this.resubscribeTimer = setTimeout(async () => {
            if (this.closed || !this.socket)
                return;
            try {
                const listed = await this.options.list();
                const next = (listed?.panes || []).filter((p) => p.agent).map((p) => String(p.pane_id)).sort().join(",");
                if (next === this.panes)
                    return;
            }
            catch {
                return;
            }
            const old = this.socket;
            this.socket = undefined;
            old?.destroy();
            void this.connect();
        }, 1500);
        this.resubscribeTimer.unref?.();
    }
    reconnectLater() {
        if (this.closed)
            return;
        clearTimeout(this.retryTimer);
        const delay = Math.min(1000 * 2 ** this.retry++, 30000);
        this.retryTimer = setTimeout(() => void this.connect(), delay);
        this.retryTimer.unref?.();
    }
    close() {
        this.closed = true;
        clearTimeout(this.retryTimer);
        clearTimeout(this.flushTimer);
        clearTimeout(this.resubscribeTimer);
        const socket = this.socket;
        this.socket = undefined;
        socket?.destroy();
        for (const done of [...this.waiters])
            done();
    }
}
exports.HerdrChangeFeed = HerdrChangeFeed;
