import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HerdrPipe } from '../../herdr-phone-panel/src/herdr-pipe.mjs';
import { pipePath } from '../restart-recovery.mjs';

const load = file => JSON.parse(readFileSync(file, 'utf8'));
const settings = load(new URL('./service.json', import.meta.url));
const pipe = new HerdrPipe({ pipePath: pipePath(settings.herdr_env.HERDR_SOCKET_PATH),
  extraMethods: ['tab.create', 'tab.close', 'pane.report_agent', 'pane.report_metadata', 'pane.rename'] });
const snapshot = async () => (await pipe.call('session.snapshot')).snapshot;
const test = `TEST-ONLY-agy-${randomUUID().slice(0, 8)}`;
const source = 'custom:consumer-acceptance-test';
const created = [];
const evidence = { test, checks: {} };
const focus = process.argv.includes('--focus');
const familyOnly = process.argv.includes('--family');
const snap = await snapshot();
const workspace = snap.workspaces.find(w => w.label === 'debug+dev');
assert.ok(workspace, 'debug+dev not found');
const watcher = load(new URL('./watcher-state.json', import.meta.url));
assert.ok(watcher.connected && Date.now() - Date.parse(watcher.connected_at) > 180000);

async function waitFor(label, f, seconds = 20) {
  const cutoff = Date.now() + seconds * 1000;
  while (Date.now() < cutoff) {
    const value = await f();
    if (value) return value;
    await sleep(350);
  }
  throw Error(`Timeout: ${label}`);
}
async function create(label) {
  const { root_pane: pane, tab } = await pipe.call('tab.create', {
    workspace_id: workspace.workspace_id, cwd: 'F:/work/research-build/herdr-session-parking',
    label, focus: false,
  });
  assert.equal(tab.label, label);
  assert.equal(tab.pane_count, 1);
  created.push({ ...pane, tab_id: tab.tab_id, initialLabel: label });
  return created.at(-1);
}
async function owned(pane) {
  const view = await snapshot();
  const tab = view.tabs.find(t => t.tab_id === pane.tab_id);
  if (!tab) return false;
  assert.equal(tab.pane_count, 1);
  assert.equal(view.panes.find(p => p.tab_id === tab.tab_id)?.terminal_id, pane.terminal_id);
  return true;
}
async function close(pane) {
  if (await owned(pane)) await pipe.call('tab.close', { tab_id: pane.tab_id });
}
async function report(pane, agent, state) {
  const id = randomUUID();
  await pipe.call('pane.report_agent', { pane_id: pane.pane_id, agent, state, source,
    agent_session_id: id });
  return id;
}
const select = (view, pane) => view.panes.find(p => p.terminal_id === pane.terminal_id);
async function family() {
  const parent = await create(`${test}-parent`);
  const child = await create(`${test}-child`);
  await report(parent, 'codex', 'idle');
  await report(child, 'agy', 'working');
  const parentId = parent.terminal_id;
  await pipe.call('pane.report_metadata', {
    pane_id: child.pane_id, source: 'custom:spawn-link', tokens: { spawned_by: parentId },
  });
  const sample = await waitFor('raw idle parent with child_running + working child', async () => {
    const view = await snapshot(), p = select(view, parent), c = select(view, child);
    evidence.familyObserved = [p, c].map(x => x && ({ pane: x.pane_id, state: x.agent_status, agent: x.agent,
      session: x.agent_session?.value, token: x.tokens?.child_running, link: x.tokens?.spawned_by }));
    return ['idle', 'done'].includes(p?.agent_status) && p.tokens?.child_running && c?.agent_status === 'working' &&
      c.tokens?.spawned_by === parentId && { parent: p.pane_id, child: c.pane_id, parentId,
        childId: c.agent_session?.value ?? `unreported:${c.terminal_id}`,
        parentRaw: p.agent_status, childRaw: c.agent_status, token: p.tokens.child_running,
        parentSessionId: p.agent_session?.value ?? `unreported:${p.terminal_id}` };
  });
  evidence.checks.family = sample;
  if (focus) {
    const marker = `sidebar:herdr:codex:${Buffer.from(sample.parentSessionId.toLowerCase()).toString('base64url')}`;
    await waitFor('FocusFlow sidebar-queue includes the working parent', async () => {
      const r = await fetch('http://127.0.0.1:8767/api/session-graph/sidebar-queue',
        { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: '{}',
          signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw Error(`FocusFlow sidebar-queue HTTP ${r.status}`);
      const queue = await r.json();
      const row = [...(queue.liveRows || []), ...(queue.rows || [])].find(row => row.id === marker);
      return queue.connected && row?.generating && (evidence.checks.focusflow = {
        parent: row.id, generating: true, sourceKind: row.sourceKind,
        childListedAsBusy: (queue.liveRows || []).some(r =>
          r.id === `sidebar:herdr:agy:${Buffer.from(sample.childId.toLowerCase()).toString('base64url')}`),
      });
    }, 35);
  }
  const started = Date.now();
  await close(parent);
  await waitFor('watcher closes disposable child', async () => !(await owned(child)));
  await waitFor('watcher logs parent and child tabs', async () => {
    const file = new URL('./watcher.log', import.meta.url);
    const log = readFileSync(file, 'utf8').slice(-1_000_000);
    return log.split('\n').some(line => line.includes('"child-closed-with-parent"') &&
      line.includes(`"tab":"${child.tab_id}"`) && line.includes(`"parent":"${parent.tab_id}"`));
  });
  evidence.checks.parentClose = { closedByWatcher: true, elapsedMs: Date.now() - started,
    parentTab: parent.tab_id, childTab: child.tab_id };
}
async function titles() {
  const fixtures = await Promise.all(['claude', 'agy'].map(async agent => {
    const pane = await create(agent);
    const title = `${test}-${agent}`;
    await pipe.call('pane.rename', { pane_id: pane.pane_id, label: title });
    await report(pane, agent, 'idle');
    return { agent, pane, title };
  }));
  await Promise.all(fixtures.map(({ pane, title, agent }) =>
    waitFor(`${agent} title daemon actual tab rename`, async () => {
      const tab = (await snapshot()).tabs.find(t => t.tab_id === pane.tab_id);
      if (tab?.label !== title) return false;
      evidence.checks[agent] = { tab: pane.tab_id, before: pane.initialLabel, after: tab.label };
      return true;
    }, 74)));
}
try {
  const checks = focus || familyOnly ? [family] : [titles, family];
  for (const check of checks) {
    try { await check(); } catch (error) {
      (evidence.errors ||= {})[check.name] = String(error);
      process.exitCode = 1;
    }
  }
} finally {
  for (const p of [...created].reverse()) {
    try { await close(p); } catch (error) { (evidence.cleanupErrors ||= []).push(String(error)); }
  }
  const variant = focus ? 'focus' : familyOnly ? 'family' : 'family-titles';
  writeFileSync(new URL(`./agy-${variant}-live-20261126.json`,
    import.meta.url), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
