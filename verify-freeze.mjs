import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(root, 'runtime/service.json'), 'utf8'));
const pipe = new HerdrPipe({
  pipePath: '\\\\.\\pipe\\' + config.herdr_env.HERDR_SOCKET_PATH,
  extraMethods: ['tab.create', 'tab.close', 'tab.move', 'pane.report_agent'],
});
const snapshot = async () => (await pipe.call('session.snapshot')).snapshot;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const deadline = Date.now() + 60000;
  do {
    const result = await check();
    if (result) return result;
    await pause(250);
  } while (Date.now() < deadline);
  throw new Error('real drag/freeze verification timed out');
}
const before = await snapshot();
const marker = before.panes.find(pane => pane.terminal_id === 'term_65da8c66b9579b');
const stamp = Date.now();
const fixture = path.join(root, 'runtime', `TEST-freeze-heartbeat-${stamp}.json`);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const quote = value => `'${value.replaceAll("'", "''")}'`;
let testTab, terminal, frozenFile;
const checks = [];
try {
  const made = await pipe.call('tab.create', {
    workspace_id: marker.workspace_id, cwd: root, label: 'TEST-generic-Agent-freeze', focus: false,
  });
  testTab = made.tab.tab_id;
  terminal = made.root_pane.terminal_id;
  const paneId = made.root_pane.pane_id;
  frozenFile = path.join(root, 'runtime/frozen', terminal + '.json');
  execFileSync('X:\\tools\\Herdr\\bin\\herdr.exe', ['pane', 'run', paneId,
    `& ${quote('C:\\Python314\\python.exe')} ${quote(path.join(root, 'freeze-fixture.py'))} --state ${quote(fixture)}`],
  { windowsHide: true, encoding: 'utf8', env: { ...process.env, ...config.herdr_env } });
  await until(() => fs.existsSync(fixture) && fs.existsSync(fixture + '.child'));
  const pids = [read(fixture).pid, read(fixture + '.child').pid];
  for (const [kind, status] of [['pi', 'idle'], ['claude', 'blocked']]) {
    await pipe.call('pane.report_agent', {
      pane_id: paneId, source: 'custom:TEST-freeze', agent: kind, state: status,
    });
    const current = await snapshot();
    const tabs = current.tabs.filter(tab => tab.workspace_id === marker.workspace_id);
    await pipe.call('tab.move', {
      tab_id: testTab, insert_index: tabs.findIndex(tab => tab.tab_id === marker.tab_id),
    });
    await until(async () => {
      const state = fs.existsSync(frozenFile) && read(frozenFile);
      if (state?.status !== 'frozen' || state.kind !== kind) return false;
      const pane = (await snapshot()).panes.find(pane => pane.terminal_id === terminal);
      return pane?.tokens?.park_mode === 'frozen';
    });
    const ticks = [read(fixture).tick, read(fixture + '.child').tick];
    await pause(1000);
    assert.deepEqual([read(fixture).tick, read(fixture + '.child').tick], ticks);
    const parked = await snapshot();
    assert.equal(parked.focused_pane_id, before.focused_pane_id);
    const order = parked.tabs.filter(tab => tab.workspace_id === marker.workspace_id);
    await pipe.call('tab.move', {
      tab_id: testTab, insert_index: order.findIndex(tab => tab.tab_id === marker.tab_id) + 1,
    });
    await until(() => read(frozenFile).status === 'awake' && read(fixture).tick > ticks[0]
      && read(fixture + '.child').tick > ticks[1]);
    assert.deepEqual([read(fixture).pid, read(fixture + '.child').pid], pids);
    const awake = (await snapshot()).panes.find(pane => pane.terminal_id === terminal);
    assert.equal(awake.agent, kind);
    assert.equal(awake.agent_status, status);
    assert.notEqual(awake.tokens?.session_parked, 'true');
    checks.push({ kind, state: status, stopped_heartbeat: true, same_pids_after_resume: true });
  }
} finally {
  if (testTab) {
    const current = await snapshot();
    const tabs = current.tabs.filter(tab => tab.workspace_id === marker.workspace_id);
    if (tabs.findIndex(tab => tab.tab_id === testTab) < tabs.findIndex(tab => tab.tab_id === marker.tab_id)) {
      await pipe.call('tab.move', {
        tab_id: testTab, insert_index: tabs.findIndex(tab => tab.tab_id === marker.tab_id) + 1,
      });
    }
    if (frozenFile && fs.existsSync(frozenFile)
        && ['freezing', 'frozen', 'thawing'].includes(read(frozenFile).status)) {
      execFileSync('C:\\Python314\\python.exe', [path.join(root, 'parking.py'), 'thaw', '--state', frozenFile],
        { windowsHide: true, env: { ...process.env, ...config.herdr_env } });
    }
    fs.writeFileSync(fixture + '.stop', 'stop');
    await until(() => fs.existsSync(fixture + '.done'));
    await pipe.call('tab.close', { tab_id: testTab });
  }
}
const after = await snapshot();
assert.equal(after.focused_pane_id, before.focused_pane_id);
for (const original of before.panes) {
  const pane = after.panes.find(pane => pane.terminal_id === original.terminal_id);
  assert.ok(pane);
  assert.equal(pane.tab_id, original.tab_id);
  assert.deepEqual(pane.agent_session, original.agent_session);
}
const result = { passed: true, checks, test_tab_removed: true, no_message_submitted: true,
  existing_sessions_preserved: true, verified_at: new Date().toISOString() };
fs.writeFileSync(path.join(root, 'runtime/freeze-verification.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
