import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { AgyReporter } from '../agy-state.mjs';
import { pipePath } from '../restart-recovery.mjs';
import { HerdrPipe } from '../../herdr-phone-panel/src/herdr-pipe.mjs';

const paneId = 'w8:p0F';
const tabId = 'w8:tZK';
const id = 'cb23a578-6cfa-4aee-8e28-1ea8151b9b69';
const root = JSON.parse(fs.readFileSync('runtime/service.json', 'utf8'));
const env = { ...process.env, ...root.herdr_env };
const pipe = new HerdrPipe({ pipePath: pipePath(env.HERDR_SOCKET_PATH),
  extraMethods: ['pane.report_metadata', 'pane.send_text', 'tab.close'] });
const run = promisify(execFile);
const cli = (...args) => run('F:/soft/Herdr/bin/herdr.exe', args, { env, timeout: 10000, windowsHide: true });
const wait = (...args) => run(process.execPath, ['wait-agy.mjs', paneId, ...args],
  { env, timeout: 110000, windowsHide: true });
const get = async () => {
  const snap = (await pipe.call('session.snapshot')).snapshot;
  const pane = snap.panes.find(p => p.pane_id === paneId);
  assert(pane?.tab_id === tabId && pane.tokens?.agy_title_session === id);
  assert.equal(snap.tabs.find(t => t.tab_id === tabId)?.label, 'TEST-agy-timeline-20261126');
  return pane;
};
const screen = () => cli('pane', 'read', paneId, '--source', 'visible', '--lines', '30').then(r => r.stdout);
const message = 'TEST-AGY-20261126: Run two PowerShell tools in sequence. First run Start-Sleep -Seconds 16; Write-Output TEST-step-one. Then run Start-Sleep -Seconds 6; Write-Output TEST-step-two. After both tools finish, reply only TEST-AGY-DONE. This is a status timing test. Do not read or modify any files.';
const hasDraft = text => text.replace(/\r?\n\s+/g, ' ').includes(`> ${message}`);
assert(['idle', 'done'].includes((await get()).agent_status));
const base = (await wait('--seq')).stdout.trim();
assert.match(base, /^\d+$/);
const before = await screen();
if (!hasDraft(before)) {
  assert.match(before, /─+\r?\n>\s*\r?\n─+/);
  await cli('pane', 'send-text', paneId, message);
  await new Promise(resolve => setTimeout(resolve, 700));
}
assert(hasDraft(await screen()));
await get();
await cli('pane', 'send-keys', paneId, 'enter');
let waitResult;
const waiting = wait(base, '100').then(r => { waitResult = r.stdout.trim(); },
  error => { waitResult = { error: error.stderr || error.message, code: error.code }; });
const reporter = new AgyReporter();
const start = Date.now();
let previous, busy = false;
while (!waitResult && Date.now() - start < 105000) {
  const pane = await get();
  const row = (await reporter.reconcile(pipe, { panes: [pane] })).get(id);
  const line = JSON.stringify({ raw: pane.agent_status, visibleToken: pane.tokens?.agy_db_state, row });
  if (line !== previous) console.log(new Date().toISOString(), line);
  previous = line;
  if (row?.state === 'working') busy = true;
  await new Promise(resolve => setTimeout(resolve, 500));
}
await waiting;
console.log(JSON.stringify({ base, waitResult, observedWorking: busy, ms: Date.now() - start }));
assert(busy);
assert.match(waitResult, /done seq=\d+/);
