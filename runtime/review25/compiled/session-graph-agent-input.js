const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const panel = (file) => import(new URL(`../../herdr-phone-panel/${file}`, import.meta.url).href);
// Reuse the phone panel's tested draft/menu classifier and targeted console
// submission. No desktop keyboard, focus switch or agent process restart.
export async function agentInputState(call, session) {
    if (session.dormant)
        return { state: "dormant", reason: "请在 Herdr 唤醒原会话" };
    if (session.state === "working")
        return { state: "working", reason: "Agent 正在执行" };
    const context = await panel("public/terminal-context.js");
    const result = await call("agent.read", { target: session.paneId, source: "visible",
        lines: 1000, format: "ansi", strip_ansi: false });
    const frame = result.read || result;
    if (session.agent === "codex") {
        const question = !frame.truncated && context.codexQuestionMenu(frame.text);
        if (question)
            return { state: question.hasDraft ? "draft" : "question",
                questionIdentity: question.identity, submitKey: question.submitKey,
                reason: question.hasDraft ? "Herdr 问题框已有输入，请先处理原输入" : "" };
        const input = context.codexContext(frame.text, frame);
        return { state: input.running ? "working" : input.state,
            reason: input.state === "dirty" ? "Herdr 输入框已有草稿，请先处理原草稿" :
                input.state === "empty" ? "" : "原会话正在菜单中或输入状态无法确认" };
    }
    if (["omp", "pi"].includes(session.agent)) {
        const lines = context.plainTerminal(frame.text).split("\n");
        const footer = lines.findLastIndex((_, index) => context.isOmpStatusFooter(lines, index));
        // The configured OMP editor is immediately above the four plan status rows.
        const status = footer - 4;
        if (!frame.truncated && !context.terminalMenu(frame.text) && footer >= 16 &&
            /^Plan:/.test(lines[status]?.trim()) &&
            lines.slice(status - 12, status).every((line) => !line.trim()))
            return { state: "empty", reason: "" };
        return { state: "unknown", reason: "原会话输入框不为空或无法确认，请在 Herdr 处理后重试" };
    }
    return { state: "unsupported", reason: "此 Agent 尚无可验证的后台输入接口，请在原会话回复" };
}
export async function sendAgentInput(call, session, input, verify, attempted = () => { }) {
    const before = await agentInputState(call, session);
    if (input.questionIdentity) {
        if (before.state !== "question" || before.questionIdentity !== input.questionIdentity)
            throw Error("问题或原输入已变化，未提交");
        await verify();
        attempted();
        // Herdr caps an individual frame; preserve UTF-8 by chunking code points.
        let chunk = "";
        for (const character of input.text) {
            if (Buffer.byteLength(chunk + character) > 12000) {
                await call("pane.send_text", { pane_id: session.paneId, text: chunk });
                chunk = "";
            }
            chunk += character;
        }
        if (chunk)
            await call("pane.send_text", { pane_id: session.paneId, text: chunk });
        await sleep(800);
        await verify();
        const after = await agentInputState(call, session);
        if (!["question", "draft"].includes(after.state) || after.questionIdentity !== input.questionIdentity)
            throw Error("问题已变化，请在原会话核对输入");
        const key = before.submitKey;
        if (!key)
            throw Error("问题提交键无法确认，请在原会话核对输入");
        if (key === "ctrl+shift+enter" && process.platform === "win32") {
            const { sendNativeSubmit } = await panel("src/native-submit.mjs");
            await sendNativeSubmit({ call }, session.paneId, session.terminalId);
        }
        else
            await call("pane.send_keys", { pane_id: session.paneId, keys: [key] });
        return;
    }
    if (before.state !== "empty")
        throw Error(before.reason || "原会话暂不可输入");
    await verify();
    attempted();
    const result = await call("agent.prompt", { target: session.paneId, text: input.text });
    if (result.type !== "agent_prompted" || result.agent?.terminal_id !== session.terminalId)
        throw Error("Herdr 未确认原会话的提交");
}
