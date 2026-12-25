import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyRegistry, loadRegistry, observeRegistry, planRecovery, resumeArgs,
  sameTarget, saveRegistry, shellArg } from './restart-registry.mjs';

const pane = { pane_id: 'w1:p1', tab_id: 't1', terminal_id: 'term1', cwd: 'C:\\Test',
  agent: 'agy', tokens: { spawned_by: 'parent', agy_title_session: 'conv-1' } };
const shell = { ...pane, terminal_id: 'term2', agent: null, tokens: {} };
const snap = (panes = [pane], name = 'name') => ({ panes, tabs: [{ tab_id: 't1', label: 'test' }],
  agents: panes.filter(p => p.agent).map(p => ({ pane_id: p.pane_id, agent: p.agent, name })) });
const info = async () => ({ foreground_processes: [{ name: 'agy.exe',
  argv: ['agy.exe', '--model=gemini-4-neon-high', '--mode', 'auto'] }] });
const observe = () => observeRegistry(snap(), {}, info);
const plan = (s, rows, parked = new Set()) => planRecovery(s, rows, parked);

test('restores missing link and plans named agy with the exact resume arguments', async () => {
  const saved = await observe();
  const result = plan(snap([{ ...shell, cwd: 'c:/test/' }]), saved);
  assert.deepEqual(result.links, [{ pane: 'w1:p1', terminal: 'term2', parent: 'parent', cwd: 'C:\\Test' }]);
  assert.equal(result.agy[0].launch, 'agent-start');
  assert.equal(result.agy[0].name, 'name');
  assert.deepEqual(resumeArgs(result.agy[0]), ['--conversation', 'conv-1', '--model', 'gemini-4-neon-high', '--mode', 'auto']);
});

test('manual agy preserves omitted mode and skips an occupied pane', async () => {
  const saved = await observeRegistry(snap([pane], null), {}, async () => ({
    foreground_processes: [{ name: 'agy.exe', argv: ['agy.exe', '--model', 'gemini-4-hydrogen-high'] }],
  }));
  const [manual] = plan(snap([shell]), saved).agy;
  assert.equal(manual.launch, 'manual');
  assert.deepEqual(resumeArgs(manual), ['--conversation', 'conv-1', '--model', 'gemini-4-hydrogen-high']);
  assert.equal(plan(snap([{ ...shell, agent: 'codex' }]), saved).skipped[0].reason, 'agent-present');
  assert.equal(plan(snap([{ ...shell, terminal_id: 'term1' }]), saved).skipped[0].reason, 'same-terminal');
  assert.equal(sameTarget({ ...shell, terminal_id: 'other' }, manual), false);
});

test('an agy that exited on the same server is recorded as stopped', async () => {
  const rows = await observeRegistry(snap([{ ...shell, terminal_id: 'term1' }]), await observe(), info);
  assert.equal(rows[pane.pane_id].agy.running, false);
  assert.deepEqual(plan(snap([shell]), rows).agy, []);
});

test('cwd mismatch and parking record skip both kinds of recovery', async () => {
  const rows = await observe();
  for (const [snapshot, parked, reason] of [
    [snap([{ ...shell, cwd: 'C:\\elsewhere' }]), new Set(), 'cwd-mismatch'],
    [snap([shell]), new Set([pane.pane_id]), 'parked'],
  ]) {
    assert.deepEqual(plan(snapshot, rows, parked), { links: [], agy: [], skipped: [{ pane: pane.pane_id, reason }] });
  }
});

test('complete snapshot removes closed panes; unchanged agy does not query processes again', async () => {
  const rows = await observe();
  assert.deepEqual(await observeRegistry(snap(), rows, () => assert.fail('unexpected process query')), rows);
  assert.deepEqual(await observeRegistry(snap([]), rows, info), {});
  const next = await observeRegistry(snap([{ ...pane, tokens: { agy_title_session: 'conv-2' } }]), rows, info);
  assert.equal(next[pane.pane_id].agy.session, 'conv-2');
});

test('bad files and valid JSON of the wrong shape both fall back to an empty registry', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-registry-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'registry.json');
  const events = [];
  for (const corrupt of ['\0\0\0', 'null', '{"version":1,"server":null,"panes":{},"recovery":3}']) {
    fs.writeFileSync(file, corrupt);
    assert.deepEqual(loadRegistry(file, event => events.push(event)), emptyRegistry());
    assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
  }
  assert.equal(events.length, 3);
  saveRegistry(file, { ...emptyRegistry(), server: '3:1234.0000000' });
  assert.equal(loadRegistry(file).server, '3:1234.0000000');
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test('keeps no-prompt and extra-folder options, and refreshes rows saved without them', async () => {
  const argv = ['agy.exe', '--dangerously-skip-permissions', '--add-dir', 'F:\\my work\\x', '--model', 'gemini-4-neon-high'];
  const full = async () => ({ foreground_processes: [{ name: 'agy.exe', argv }] });
  const old = await observeRegistry(snap([pane], null), {}, info);
  delete old['w1:p1'].agy.extra;
  const saved = await observeRegistry(snap([pane], null), old, full);
  const [manual] = plan(snap([shell]), saved).agy;
  assert.deepEqual(resumeArgs(manual), ['--dangerously-skip-permissions', '--add-dir', 'F:\\my work\\x',
    '--conversation', 'conv-1', '--model', 'gemini-4-neon-high']);
  const reread = await observeRegistry(snap([pane], null), saved, info, new Set(), () => false);
  assert.deepEqual(reread['w1:p1'].agy.extra, []);
  assert.deepEqual(await observeRegistry(snap([pane], null), saved, async () => null, new Set(), () => false), saved);
  const missed = await observeRegistry(snap([pane], null), {}, async () => null);
  assert.equal(missed['w1:p1'].agy.launch_known, false);
  assert.equal((await observeRegistry(snap([pane], null), missed, full))['w1:p1'].agy.launch_known, true);
  assert.equal(shellArg('F:\\my work\\x'), "'F:\\my work\\x'");
  assert.equal(shellArg('--add-dir'), '--add-dir');
  saved['w1:p1'].agy.extra = ['--add-dir', "F:\\x'; calc"];
  assert.equal(plan(snap([shell]), saved).skipped[0].reason, 'agy-launch-unknown');
});
