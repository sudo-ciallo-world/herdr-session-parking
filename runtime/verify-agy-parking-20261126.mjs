import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HerdrPipe } from '../../herdr-phone-panel/src/herdr-pipe.mjs';
import { pipePath } from '../restart-recovery.mjs';
const run = promisify(execFile);
const paneId = 'w8:p0F';
const label = 'TEST-agy-timeline-20261126';
const settings = JSON.parse(fs.readFileSync('runtime/service.json', 'utf8'));
const isolate = path.resolve('runtime', 'agy-parking-proof-20261126');
fs.mkdirSync(isolate, { recursive: true });
const pipe = new HerdrPipe({ pipePath: pipePath(settings.herdr_env.HERDR_SOCKET_PATH),
  extraMethods: ['tab.move', 'pane.report_metadata'] });
const snapshot = () => pipe.call('session.snapshot').then(r => r.snapshot);
const view = await snapshot();
const target = view.panes.find(p => p.pane_id === paneId);
const tab = view.tabs.find(t => t.tab_id === target?.tab_id && t.label === label);
const marker = view.panes.find(p => p.workspace_id === target?.workspace_id &&
  p.tokens?.sidebar_separator === 'workspace-retention');
const session = target?.tokens?.agy_title_session;
const journal = path.join(isolate, 'parked', `${session}.json`);
const resumeFixture = process.argv.includes('--recover') && fs.existsSync(journal);
if (!session || !tab || !marker || (!resumeFixture &&
    (target.agent !== 'agy' || target.agent_status !== 'idle' || target.tokens?.agy_db_state !== 'idle'))) {
  throw Error('test pane identity or readiness did not match');
}
const registry = JSON.parse(fs.readFileSync('runtime/restart-registry.json', 'utf8'));
const saved = resumeFixture ? JSON.parse(fs.readFileSync(path.join(isolate, 'restart-registry.json'), 'utf8')).panes[paneId]?.agy
  : registry.panes[paneId]?.agy;
if (saved?.session !== session || saved?.terminal_id !== target.terminal_id || !saved.model || !saved.mode) {
  throw Error('test pane did not have a matching launch record');
}
fs.writeFileSync(path.join(isolate, 'restart-registry.json'), JSON.stringify({ panes: { [paneId]: { agy: saved } } }));
const order = view.tabs.filter(t => t.workspace_id === target.workspace_id && t.tab_id !== tab.tab_id);
if (!resumeFixture) await pipe.call('tab.move', { tab_id: tab.tab_id, insert_index: order.findIndex(t => t.tab_id === marker.tab_id) });
const args = resumeFixture ? ['restore-startup', '--state', journal]
  : ['auto-park', '--pane', paneId, '--terminal', target.terminal_id, '--session', session];
const command = await run('C:/Python314/python.exe', ['parking.py', ...args], {
  windowsHide: true, timeout: 45000, env: { ...process.env, ...settings.herdr_env, HERDR_PARKING_RUNTIME: isolate },
});
console.log(command.stdout.trim());
const pane = async () => (await pipe.call('pane.get', { pane_id: paneId })).pane;
let parked = await pane();
if (parked.terminal_id !== target.terminal_id || parked.agent !== 'parked-agy' ||
  parked.tokens?.parked_session_id !== session) throw Error('parked identity mismatch');
const fresh = await snapshot();
const activeOrder = fresh.tabs.filter(t => t.workspace_id === target.workspace_id && t.tab_id !== tab.tab_id);
await pipe.call('tab.move', { tab_id: tab.tab_id, insert_index: activeOrder.findIndex(t => t.tab_id === marker.tab_id) + 1 });
// Native Enter is sent exactly once to the validated, empty, disposable waiter.
parked = await pane();
if (parked.terminal_id !== target.terminal_id || parked.tokens?.parked_session_id !== session) throw Error('waiter changed');
const read = await pipe.call('pane.read', { pane_id: paneId, source: 'visible', lines: 60, strip_ansi: true, format: 'text' });
if (read.read?.text?.trimEnd().split('\n').at(-1).trim() !== '>') throw Error('waiter has input');
await pipe.call('pane.send_keys', { pane_id: paneId, keys: ['enter'] });
for (let i = 0; i < 60; i++) {
  await new Promise(r => setTimeout(r, 350));
  const live = await pane();
  if (live.agent !== 'agy' || live.tokens?.agy_title_session !== session) continue;
  const info = (await pipe.call('pane.process_info', { pane_id: paneId })).process_info;
  const args = info.foreground_processes.find(p => p.name.toLowerCase() === 'agy.exe')?.argv || [];
  const value = flag => args[args.indexOf(flag) + 1];
  if (value('--model') !== saved.model || value('--mode') !== saved.mode || value('--conversation') !== session) continue;
  console.log(JSON.stringify({ verified: true, session, model: saved.model, mode: saved.mode, pane: paneId }));
  process.exit(0);
}
throw Error('resumed agy identity was not verified');
