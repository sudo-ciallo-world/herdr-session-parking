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
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const snapshot = async () => (await pipe.call('session.snapshot')).snapshot;
async function until(predicate) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await pause(500);
  }
  throw new Error('OMP live verification timed out');
}
const before = await snapshot();
const original = before.panes.find(p => p.pane_id === 'w8:pA6');
assert.equal(original.agent, 'omp');
const sessionPath = original.agent_session.value;
const id = fs.readFileSync(sessionPath, 'utf8').split('\n').filter(Boolean)
  .map(JSON.parse).find(entry => entry.type === 'session').id;
const journalPath = path.join(root, 'runtime/parked', id + '.json');
const tabs = before.tabs.filter(t => t.workspace_id === original.workspace_id).map(t => t.tab_id);
const initialIndex = tabs.indexOf(original.tab_id);
const historySize = fs.statSync(sessionPath).size;
const initialProcess = (await pipe.call('pane.process_info', { pane_id: original.pane_id })).process_info;
const initialScreen = (await pipe.call('pane.read', {
  pane_id: original.pane_id, source: 'visible', lines: 8, format: 'text',
})).read.text;
const result = { started_at: new Date().toISOString(), pane: original.pane_id, session: id };
try {
  await pipe.call('tab.move', { tab_id: original.tab_id, insert_index: tabs.indexOf('w8:t8J') });
  await until(async () => fs.existsSync(journalPath)
    && JSON.parse(fs.readFileSync(journalPath, 'utf8')).status === 'parked');
  const parked = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(parked.pane.session_ref, sessionPath);
  assert.deepEqual(parked.pane.resume_argv, initialProcess.foreground_processes[0].argv);
  result.automatic_parking = true;
  const read = (await pipe.call('pane.read', {
    pane_id: original.pane_id, source: 'recent_unwrapped', lines: 20, format: 'text',
  })).read.text;
  assert.ok(read.includes(parked.recovery_command));
  result.recovery_command_visible = true;
  await pipe.call('tab.move', { tab_id: original.tab_id, insert_index: initialIndex + 1 });
  await pipe.call('pane.send_keys', { pane_id: original.pane_id, keys: ['enter'] });
  await until(async () => {
    const pane = (await snapshot()).panes.find(p => p.terminal_id === original.terminal_id);
    return pane.agent === 'omp' && pane.agent_session?.value === sessionPath;
  });
  await until(async () => {
    const screen = (await pipe.call('pane.read', {
      pane_id: original.pane_id, source: 'visible', lines: 8, format: 'text',
    })).read.text;
    return screen.includes('deepseek-v4.1-flash') && screen.includes('high');
  });
  const after = await snapshot();
  const pane = after.panes.find(p => p.terminal_id === original.terminal_id);
  assert.equal(pane.label, original.label);
  assert.deepEqual(after.tabs.filter(t => t.workspace_id === original.workspace_id).map(t => t.tab_id), tabs);
  const descriptor = fs.openSync(sessionPath, 'r');
  const appended = Buffer.alloc(fs.statSync(sessionPath).size - historySize);
  fs.readSync(descriptor, appended, 0, appended.length, historySize);
  fs.closeSync(descriptor);
  const entries = appended.toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(entries.every(entry => entry.type !== 'message'));
  result.appended_event_types = entries.map(entry => entry.type);
  result.no_message_submitted = true;
  result.session_and_label_preserved = true;
  result.original_runtime_model_and_effort_visible = initialScreen.includes('deepseek-v4.1-flash')
    && initialScreen.includes('high');
  result.completed_at = new Date().toISOString();
  fs.writeFileSync(path.join(root, 'runtime/live-omp-verification.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  const current = await snapshot();
  const order = current.tabs.filter(t => t.workspace_id === original.workspace_id).map(t => t.tab_id);
  const index = order.indexOf(original.tab_id);
  if (index !== initialIndex) {
    await pipe.call('tab.move', { tab_id: original.tab_id, insert_index: index < initialIndex ? initialIndex + 1 : initialIndex });
  }
}
