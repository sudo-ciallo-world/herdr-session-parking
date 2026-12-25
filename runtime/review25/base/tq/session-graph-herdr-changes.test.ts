import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { HerdrChangeFeed } from "./session-graph-herdr-changes.js";

class FakeSocket extends EventEmitter {
  written: any[] = [];
  destroyed = false;
  setEncoding() { return this as any; }
  write(line: string) { this.written.push(JSON.parse(line)); return true; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } return this as any; }
  send(row: object) { this.emit("data", JSON.stringify(row) + "\n"); }
}
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!condition() && Date.now() < deadline) await tick(10);
  assert.ok(condition(), "expected test connection did not start");
}

test("TEST ONLY: change feed subscribes per agent pane, wakes waiters on Herdr events and re-subscribes on new panes", async () => {
  const sockets: FakeSocket[] = [];
  let panes = [{ pane_id: "TEST:a", agent: "codex" }, { pane_id: "TEST:shell", agent: "" }];
  const feed = new HerdrChangeFeed({ coalesceMs: 5, list: async () => ({ panes }),
    connect: () => { const s = new FakeSocket(); sockets.push(s); setImmediate(() => s.emit("connect")); return s as any; } });
  try {
    const first = await feed.changes(undefined, 25);
    assert.equal(first.changed, true, "unknown cursor refreshes at once");
    await until(() => !!sockets[0]?.written.length);
    const subs = sockets[0].written[0].params.subscriptions;
    assert.ok(subs.some((s: any) => s.type === "pane.focused"));
    assert.ok(subs.some((s: any) => s.type === "pane.updated"));
    assert.deepEqual(subs.filter((s: any) => s.pane_id).map((s: any) => s.pane_id), ["TEST:a"]);
    sockets[0].send({ id: "sg-changes", result: { type: "subscribed" } });

    const started = Date.now();
    const waiting = feed.changes(first.seq, 25);
    await tick(20);
    sockets[0].send({ event: "pane_agent_status_changed", data: { pane_id: "TEST:a", agent_status: "idle" } });
    const woke = await waiting;
    assert.equal(woke.changed, true);
    assert.ok(Date.now() - started < 1000, "an event ends the long poll immediately");

    const quiet = await feed.changes(woke.seq, 0.05);
    assert.equal(quiet.changed, false, "no event: the poll simply times out");

    panes = [...panes, { pane_id: "TEST:b", agent: "claude" }];
    sockets[0].send({ event: "pane_created", data: { pane_id: "TEST:b" } });
    await until(() => !!sockets[1]?.written.length);
    assert.equal(sockets.length, 2, "a new agent pane gets its own status subscription");
    assert.deepEqual(sockets[1].written[0].params.subscriptions.filter((s: any) => s.pane_id).map((s: any) => s.pane_id),
      ["TEST:a", "TEST:b"]);
  } finally { feed.close(); }
});

test("TEST ONLY: Herdr disconnect counts as a change and reconnects with backoff, waiters stay bounded", async () => {
  const sockets: FakeSocket[] = [];
  const feed = new HerdrChangeFeed({ coalesceMs: 5, list: async () => ({ panes: [] }),
    connect: () => { const s = new FakeSocket(); sockets.push(s); setImmediate(() => s.emit("connect")); return s as any; } });
  try {
    const { seq } = await feed.changes(undefined, 0);
    await tick(5);
    const waiting = feed.changes(seq, 25);
    sockets[0].destroy();
    assert.equal((await waiting).changed, true, "missed events after a drop must not be silently lost");
    await tick(1100);
    assert.equal(sockets.length, 2, "reconnects after the first backoff step");
    const now = (await feed.changes(undefined, 0)).seq;
    const many = Array.from({ length: 16 }, () => feed.changes(now, 25));
    await assert.rejects(feed.changes(now, 25), /过多/);
    feed.close();
    await Promise.all(many);
  } finally { feed.close(); }
});

test("terminal-only updates do not wake the reader; metadata transitions do", async () => {
  const socket = new FakeSocket();
  const pane = { pane_id: "TEST:p", terminal_id: "test", agent: "agy", agent_status: "idle" };
  let invalidations = 0;
  const feed = new HerdrChangeFeed({ coalesceMs: 10, list: async () => ({ panes: [pane] }),
    onChange: () => { invalidations++; },
    connect: () => { setImmediate(() => socket.emit("connect")); return socket as any; } });
  try {
    const initial = await feed.changes(undefined, 0);
    await until(() => !!socket.written.length);
    for (let i = 0; i < 40; i++)
      socket.send({ event: "pane_updated", data: { pane: { ...pane, revision: i, scroll: { offset: i } } } });
    assert.equal((await feed.changes(initial.seq, .04)).changed, false);
    assert.equal(invalidations, 0);
    const pending = feed.changes(initial.seq, 1);
    for (const tokens of [{ child_running: "running" }, {}, { agy_db_state: "working" }, {}, { bg_running: "true" }])
      socket.send({ event: "pane_updated", data: { pane: { ...pane, tokens } } });
    const changed = await pending;
    assert.equal(changed.seq, initial.seq + 1);
    assert.equal(invalidations, 1);
    socket.send({ event: "pane_updated", data: { pane } });
    assert.equal((await feed.changes(changed.seq, 1)).changed, true, "clearing a token must wake the reader");
  } finally { feed.close(); }
});
