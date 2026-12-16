import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const pipe = new HerdrPipe({
  pipePath: '\\\\.\\pipe\\' + process.env.HERDR_SOCKET_PATH,
  extraMethods: ['tab.move'],
});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const snapshot = async () => (await pipe.call('session.snapshot')).snapshot;
const journal = id => JSON.parse(fs.readFileSync(path.join(root, 'runtime/parked', id + '.json'), 'utf8'));
const target = 'w8:pA1';
const session = '01a0c9db-4d28-7320-a8cb-7b26df7fa2c4';
const before = await snapshot();
const pane = before.panes.find(p => p.pane_id === target);
assert.equal(pane.tokens.session_parked, 'true');
const oldJournal = journal(session);
const historyBytes = fs.statSync(oldJournal.pane.thread.rollout_path).size;
const originalTabs = before.tabs.filter(t => t.workspace_id === 'w8').map(t => t.tab_id);
const otherAgents = before.agents.filter(p => p.pane_id !== target);
const otherProcesses = new Map();
for (const other of otherAgents) {
  const info = (await pipe.call('pane.process_info', { pane_id: other.pane_id })).process_info;
  otherProcesses.set(other.terminal_id, info.foreground_processes.map(p => p.pid));
}
const result = { started_at: new Date().toISOString(), target, session };

async function until(predicate, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await wait(500);
  }
  throw new Error('live verification timed out');
}

try {
  await pipe.call('pane.send_keys', { pane_id: target, keys: ['enter'] });
  const awake = await until(async () => {
    const current = (await snapshot()).panes.find(p => p.terminal_id === pane.terminal_id);
    return current?.agent === 'codex' && current.agent_session?.value === session && current;
  });
  const resumed = journal(session);
  assert.equal(resumed.status, 'awake');
  await wait(2500);
  assert.equal(journal(session).status, 'awake');
  result.wake_above_does_not_repark = true;
  const markerIndex = originalTabs.indexOf('w8:t8J');
  await pipe.call('tab.move', { tab_id: awake.tab_id, insert_index: markerIndex + 1 });
  await until(async () => {
    const state = JSON.parse(fs.readFileSync(path.join(root, 'runtime/watcher-state.json'), 'utf8'));
    return state.positions.some(p => p.terminal === pane.terminal_id && !p.above);
  });
  await pipe.call('tab.move', { tab_id: awake.tab_id, insert_index: originalTabs.indexOf(pane.tab_id) });
  await until(async () => journal(session).status === 'parked');
  result.automatic_parking = true;
  const parked = journal(session);
  assert.equal(parked.pane.session_id, session);
  assert.equal(parked.pane.terminal_id, pane.terminal_id);
  assert.equal(parked.pane.label, pane.label);
  assert.deepEqual(parked.pane.effective, oldJournal.pane.effective);
  const descriptor = fs.openSync(parked.pane.thread.rollout_path, 'r');
  const appended = Buffer.alloc(fs.statSync(parked.pane.thread.rollout_path).size - historyBytes);
  fs.readSync(descriptor, appended, 0, appended.length, historyBytes);
  fs.closeSync(descriptor);
  const appendedEvents = appended.toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(appendedEvents.every(event =>
    event.type === 'event_msg' && event.payload.type === 'thread_settings_applied'));
  result.appended_event_types = appendedEvents.map(event => event.payload.type);
  result.no_message_submitted = true;
  result.settings_and_identity_preserved = true;
  result.original_agent_pid = resumed.resumed.pid;
  result.replacement_waiter_pid = parked.waiter.pid;
  const after = await snapshot();
  assert.deepEqual(after.tabs.filter(t => t.workspace_id === 'w8').map(t => t.tab_id), originalTabs);
  result.tab_order_restored = true;
  for (const other of otherAgents) {
    const current = after.panes.find(p => p.terminal_id === other.terminal_id);
    assert.ok(current, other.pane_id);
    const info = (await pipe.call('pane.process_info', { pane_id: current.pane_id })).process_info;
    assert.deepEqual(info.foreground_processes.map(p => p.pid), otherProcesses.get(other.terminal_id));
  }
  result.other_processes_preserved = true;
  result.prompts = [];
  for (const file of fs.readdirSync(path.join(root, 'runtime/parked'))) {
    const record = JSON.parse(fs.readFileSync(path.join(root, 'runtime/parked', file), 'utf8'));
    if (record.status !== 'parked') continue;
    const read = (await pipe.call('pane.read', {
      pane_id: record.pane.pane_id, source: 'recent_unwrapped', lines: 20,
      format: 'text', strip_ansi: true,
    })).read;
    assert.ok(read.text.includes(record.recovery_command));
    assert.ok(read.text.includes(record.pane.session_id));
    assert.ok(read.text.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(read.text.includes('--dangerously-bypass-hook-trust'));
    result.prompts.push({ pane: record.pane.pane_id, verified: true });
  }
  result.completed_at = new Date().toISOString();
  fs.writeFileSync(path.join(root, 'runtime/live-move-verification.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  const current = await snapshot();
  const tabs = current.tabs.filter(t => t.workspace_id === 'w8').map(t => t.tab_id);
  if (tabs.indexOf(pane.tab_id) !== originalTabs.indexOf(pane.tab_id)) {
    await pipe.call('tab.move', { tab_id: pane.tab_id, insert_index: originalTabs.indexOf(pane.tab_id) });
  }
}
