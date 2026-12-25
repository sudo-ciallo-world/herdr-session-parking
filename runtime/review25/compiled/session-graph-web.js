import { randomUUID } from "node:crypto";
const CDP = "http://127.0.0.1:9222"; // Never connect to the user's daily browser.
async function json(url, method = "GET") {
    const response = await fetch(url, { method, signal: AbortSignal.timeout(10000) });
    if (!response.ok)
        throw new Error(`专用浏览器返回 ${response.status}`);
    return response.json();
}
export async function graphBrowserCommand(target, expression) {
    if (!target.webSocketDebuggerUrl.startsWith("ws://127.0.0.1:9222/"))
        throw new Error("拒绝非专用调试浏览器");
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    try {
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { socket.close(); reject(new Error("专用浏览器操作超时")); }, 15000);
            const finish = (fn) => { clearTimeout(timer); fn(); };
            socket.onerror = () => finish(() => reject(new Error("专用浏览器断开")));
            socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate",
                params: { expression, awaitPromise: true, returnByValue: true } }));
            socket.onmessage = (event) => {
                const packet = JSON.parse(String(event.data));
                if (packet.id !== 1)
                    return;
                if (packet.error || packet.result?.exceptionDetails)
                    finish(() => reject(new Error("网页脚本未成功，未自动重试")));
                else
                    finish(() => resolve(packet.result?.result?.value));
            };
        });
    }
    finally {
        socket.close();
    }
}
const readPage = `(() => ({
  url: location.href,
  login: Boolean(document.querySelector('[data-testid="login-button"], a[href*="/auth/login"]')),
  challenge: Boolean(document.querySelector('#challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare.com"]')),
  editor: Boolean(document.querySelector('#prompt-textarea[contenteditable="true"], textarea#prompt-textarea')),
  busy: Boolean(document.querySelector('[data-testid="stop-button"]')),
  userCount: document.querySelectorAll('[data-message-author-role="user"]').length,
  results: [...document.querySelectorAll('[data-message-author-role="assistant"]')].map(n => ({
    text: n.innerText,
    links: [...n.querySelectorAll('a[href]')].map(a => ({text:a.innerText, url:a.href}))
  }))
}))()`;
/** Read historical owned research tabs only. New web tasks belong to the
 * extension worker in the user's daily browser, with scheduler admission. */
export class SessionGraphWeb {
    workflow;
    timer;
    running = false;
    stopped = false;
    pending;
    stable = new Map();
    constructor(workflow) {
        this.workflow = workflow;
    }
    wake() {
        if (this.stopped || this.timer || this.running || !this.workflow.pendingWeb().length)
            return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.pending = this.tick().catch(() => { this.stopped = true; });
        }, 3000);
        this.timer.unref();
    }
    async fail(job, text) {
        const latest = this.workflow.get(job.owner, job.id);
        if (latest.phase !== "running")
            return;
        await this.workflow.action(job.owner, job.id, { action: "web_blocked", revision: latest.revision, opId: randomUUID(), text });
    }
    async tick() {
        this.running = true;
        try {
            for (let job of this.workflow.pendingWeb()) {
                try {
                    if (!job.webTargetId || !["sending", "sent"].includes(job.webSubmission || "")) {
                        await this.fail(job, "旧调试浏览器通道已停止派发。请在 Session Graph 选择“GPT 网页做”，由日常浏览器扩展按闲置规则发送。");
                        continue;
                    }
                    const targets = await json(`${CDP}/json/list`);
                    const target = targets.find((t) => t.id === job.webTargetId);
                    if (!target)
                        throw new Error("本任务的研究标签页已关闭；未另开标签重发。请先人工检查");
                    if (!/^https:\/\/chatgpt\.com(?:\/|$)/.test(target.url)) {
                        await this.workflow.webGate(job.owner, job.id, { kind: "manual", action: "请在本任务的专用研究标签页完成登录，再回复“已完成”。", reason: "页面离开了 ChatGPT，自动化已暂停。", minutes: 2 });
                        continue;
                    }
                    const page = await graphBrowserCommand(target, readPage);
                    if (page.login || page.challenge) {
                        await this.workflow.webGate(job.owner, job.id, { kind: "manual", action: "请在本任务的新 ChatGPT 标签页完成登录或人工验证，再回复“已完成”。",
                            reason: "登录或访问验证需要你本人；不会刷新、绕过或自动重试验证。", minutes: 2 });
                        continue;
                    }
                    if (job.webSubmission === "sending") {
                        if (page.userCount > 0) {
                            await this.workflow.webProgress(job.owner, job.id, { webSubmission: "sent" });
                            continue;
                        }
                        throw new Error("消息发送结果不确定；为避免重复提交，请人工检查研究标签页");
                    }
                    if (page.busy || !page.results.length) {
                        this.stable.delete(job.id);
                        continue;
                    }
                    const last = page.results.at(-1);
                    const result = `${last.text}\n\n来源链接：\n${last.links.map((l) => `${l.text}: ${l.url}`).join("\n")}\n\n研究会话：${page.url}`;
                    const before = this.stable.get(job.id);
                    if (!before || before.value !== result) {
                        this.stable.set(job.id, { value: result, since: Date.now() });
                        continue;
                    }
                    if (Date.now() - before.since < 6000)
                        continue;
                    const latest = this.workflow.get(job.owner, job.id);
                    await this.workflow.action(job.owner, job.id, { action: "web_result", revision: latest.revision, opId: randomUUID(), text: result });
                    this.stable.delete(job.id);
                }
                catch (error) {
                    await this.fail(job, error instanceof Error ? error.message : "网页研究受阻");
                }
            }
        }
        finally {
            this.running = false;
            this.wake();
        }
    }
    async close() { this.stopped = true; clearTimeout(this.timer); await this.pending; }
}
