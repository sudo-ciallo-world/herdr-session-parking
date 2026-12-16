import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(root, 'runtime/service.json'), 'utf8'));
const env = { ...process.env, ...config.herdr_env };
const pipe = new HerdrPipe({
  pipePath: '\\\\.\\pipe\\' + config.herdr_env.HERDR_SOCKET_PATH,
  extraMethods: ['tab.move'],
});
const snapshot = async () => (await pipe.call('session.snapshot')).snapshot;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const target = process.argv[2];
if (!target) throw new Error('explicit idle target pane required');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
async function until(check) {
  const deadline = Date.now() + 90000;
  do {
    const value = await check();
    if (value) return value;
    await pause(400);
  } while (Date.now() < deadline);
  throw new Error('workspace parking / current-version wake timed out');
}
const before = await snapshot();
const pane = before.panes.find(pane => pane.pane_id === target);
assert.equal(pane.agent, 'codex');
assert.ok(['idle', 'done'].includes(pane.agent_status));
const marker = before.panes.find(item => item.workspace_id === pane.workspace_id
  && item.tokens?.sidebar_separator === 'workspace-retention');
assert.ok(marker, 'target has its own workspace retention separator');
const python = code => execFileSync('C:\\Python314\\python.exe', ['-c', code], {
  cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 45000,
});
const prepared = JSON.parse(python(
  'import parking,json; live=parking.herdr("pane","get",' + JSON.stringify(target) + ')["pane"]; '
  + 'print(json.dumps(parking.prepare_auto(' + JSON.stringify(target)
  + ',live,live["agent_session"]["value"])))',
));
const version = exe => execFileSync(exe, ['--version'], {
  windowsHide: true, encoding: 'utf8', timeout: 10000,
}).trim();
const result = {
  started_at: new Date().toISOString(), target, workspace: pane.workspace_id,
  session: prepared.session_id, before_version: version(prepared.resume_argv[0]),
};
const journalPath = path.join(root, 'runtime/parked', prepared.session_id + '.json');
const historyBytes = fs.statSync(prepared.thread.rollout_path).size;
async function move(above) {
  const current = await snapshot();
  const tabs = current.tabs.filter(tab => tab.workspace_id === pane.workspace_id);
  await pipe.call('tab.move', {
    tab_id: pane.tab_id,
    insert_index: tabs.findIndex(tab => tab.tab_id === marker.tab_id) + (above ? 0 : 1),
  });
}
await move(true);
await until(() => fs.existsSync(journalPath) && read(journalPath).status === 'parked');
assert.equal(read(journalPath).prompt_version, 4);
const screen = (await pipe.call('pane.read', {
  pane_id: target, source: 'visible', lines: 10, format: 'text', strip_ansi: true,
})).read.text;
assert.ok(screen.trimEnd().endsWith('>'), 'parking prompt has no user input');
await pipe.call('pane.send_keys', { pane_id: target, keys: ['enter'] });
const awake = await until(async () => {
  const journal = read(journalPath);
  const live = (await snapshot()).panes.find(item => item.terminal_id === pane.terminal_id);
  return journal.status === 'awake' && live?.agent === 'codex'
    && live.agent_session?.value === prepared.session_id && journal;
});
result.after_version = version(awake.resumed.exe);
assert.deepEqual(awake.wake_argv.slice(1), prepared.resume_argv.slice(1));
assert.notEqual(awake.resumed.pid, prepared.native.pid);
result.new_native_process = awake.resumed.pid;
result.settings_arguments_preserved = true;
const current = (await snapshot()).panes.find(item => item.terminal_id === pane.terminal_id);
assert.equal(current.workspace_id, pane.workspace_id);
assert.equal(current.tab_id, pane.tab_id);
assert.equal(current.cwd, pane.cwd);
assert.equal(current.label, pane.label);
result.identity_and_workspace_preserved = true;
await until(async () => {
  try {
    python('import parking,json; p=json.loads(' + JSON.stringify(JSON.stringify(prepared))
      + '); j=json.loads(open(' + JSON.stringify(journalPath)
      + ',encoding="utf-8").read()); p["native"]={**j["resumed"],"argv":j["wake_argv"]}; '
      + 'p["resumed_from_parking"]=True; parking.verify_idle(p)');
    return true;
  } catch {
    return false;
  }
});
await move(false);
await until(() => read(path.join(root, 'runtime/watcher-state.json')).positions
  .some(position => position.terminal === pane.terminal_id && !position.above));
await move(true);
await until(() => read(journalPath).status === 'parked');
const parked = read(journalPath);
assert.deepEqual(parked.pane.effective, prepared.effective);
const descriptor = fs.openSync(prepared.thread.rollout_path, 'r');
const appended = Buffer.alloc(fs.statSync(prepared.thread.rollout_path).size - historyBytes);
fs.readSync(descriptor, appended, 0, appended.length, historyBytes);
fs.closeSync(descriptor);
const entries = appended.toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
assert.ok(entries.every(entry => !(entry.type === 'response_item'
  && entry.payload?.type === 'message' && entry.payload?.role === 'user')
  && !(entry.type === 'event_msg' && ['user_message', 'task_started'].includes(entry.payload?.type))));
result.no_message_or_task_submitted = true;
result.left_parked_above_workspace_separator = true;
result.completed_at = new Date().toISOString();
fs.writeFileSync(path.join(root, 'runtime/workspace-wake-verification.json'),
  JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
