import assert from 'node:assert/strict';
import test from 'node:test';
import { ExitFollow, EXIT_GRACE_MS } from './exit-follow.mjs';
import { identities, OrphanLinks, parentTabs } from './spawn-links.mjs';

function pane(id, extra = {}) {
  return { pane_id: 'p-' + id, terminal_id: 'term-' + id, tab_id: 't-' + id, workspace_id: 'w',
    tokens: {}, ...extra };
}
const claude = (id, session, tokens = {}) => pane(id, { agent: 'claude', agent_status: 'idle',
  agent_session: { agent: 'claude', value: session }, tokens: { claude_title_session: session, ...tokens } });
const agy = (id, session, tokens = {}) => pane(id, { agent: 'agy', agent_status: 'idle',
  tokens: { agy_title_session: session, agy_db_state: 'idle', ...tokens } });
const shell = (id, tokens = {}) => pane(id, { agent: null, tokens });
const parkedAgy = (id, session, tokens = {}) => pane(id, { agent: 'parked-agy',
  tokens: { parked_session_id: session, session_parked: 'true', ...tokens } });
const snap = (...panes) => ({ workspaces: [{ workspace_id: 'w' }],
  tabs: panes.map(p => ({ tab_id: p.tab_id, workspace_id: 'w' })), panes });

test('parent /exit marks the pane, then parks the child after the grace period', () => {
  const follow = new ExitFollow();
  const child = agy('c', 'agy-1', { spawned_by: 'sess-P' });
  let out = follow.observe(snap(claude('P', 'sess-P'), child), 1, true, 0);
  assert.equal(out.park.length, 0);
  out = follow.observe(snap(shell('P'), child), 1, true, 1000);
  assert.deepEqual(out.exitedNow, [{ session: 'sess-P', pane: 'p-P' }]);
  assert.deepEqual(out.tokens, [{ pane_id: 'p-P', source: 'custom:exit-follow', tokens: { exited_session: 'sess-P' } }]);
  assert.equal(out.park.length, 0, 'still in grace period');
  const marked = shell('P', { exited_session: 'sess-P' });
  out = follow.observe(snap(marked, child), 1, true, 1000 + EXIT_GRACE_MS);
  assert.deepEqual(out.park.map(item => [item.pane.pane_id, item.parent]), [['p-c', 'sess-P']]);
  assert.equal(out.tokens.length, 0);
});

test('the exited marker keeps the link and the sidebar grouping alive', () => {
  const marked = shell('P', { exited_session: 'sess-P' });
  const child = agy('c', 'agy-1', { spawned_by: 'sess-P' });
  assert.ok(identities(marked).includes('sess-P'));
  assert.equal(parentTabs(snap(marked, child)).get('t-c'), 't-P');
  const orphans = new OrphanLinks();
  for (const now of [0, 4000, 8000, 12000]) assert.deepEqual(orphans.observe(snap(marked, child), 1, true, now), []);
});

test('resuming the parent wakes only children parked because of the exit', () => {
  const follow = new ExitFollow();
  follow.observe(snap(claude('P', 'sess-P')), 1, true, 0);
  follow.observe(snap(shell('P')), 1, true, 1000);
  const child = agy('c', 'agy-1', { spawned_by: 'sess-P' });
  follow.recordParked(child, 'sess-P');
  const parkedChild = parkedAgy('c', 'agy-1', { spawned_by: 'sess-P' });
  const manual = parkedAgy('m', 'agy-2', { spawned_by: 'sess-P' });
  let out = follow.observe(snap(shell('P', { exited_session: 'sess-P' }), parkedChild, manual), 1, true, 20000);
  assert.equal(out.wake.length, 0, 'parent still gone');
  out = follow.observe(snap(claude('P', 'sess-P', { exited_session: 'sess-P' }), parkedChild, manual), 1, true, 30000);
  assert.deepEqual(out.resumed, ['sess-P']);
  assert.deepEqual(out.wake.map(item => item.pane.pane_id), ['p-c']);
  assert.deepEqual(out.tokens, [{ pane_id: 'p-P', source: 'custom:exit-follow', tokens: { exited_session: null } }]);
});

test('resume in another pane also counts', () => {
  const follow = new ExitFollow();
  follow.observe(snap(claude('P', 'sess-P')), 1, true, 0);
  follow.observe(snap(shell('P')), 1, true, 1000);
  follow.recordParked(agy('c', 'agy-1'), 'sess-P');
  const out = follow.observe(snap(shell('P', { exited_session: 'sess-P' }), claude('Q', 'sess-P'),
    parkedAgy('c', 'agy-1')), 1, true, 40000);
  assert.deepEqual(out.resumed, ['sess-P']);
  assert.equal(out.wake.length, 1);
});

test('parking, /clear, a Herdr reconnect and a closed tab are not exits', () => {
  const follow = new ExitFollow();
  const child = agy('c', 'agy-1', { spawned_by: 'sess-P' });
  follow.observe(snap(claude('P', 'sess-P'), child), 1, true, 0);
  // parked parent keeps its id
  let out = follow.observe(snap(pane('P', { agent: 'parked-claude',
    tokens: { parked_session_id: 'sess-P', session_parked: 'true' } }), child), 1, true, 1000);
  assert.equal(out.exitedNow.length, 0);
  // /clear: new session in the same pane
  follow.observe(snap(claude('P', 'sess-P'), child), 1, true, 2000);
  out = follow.observe(snap(claude('P', 'sess-N'), child), 1, true, 3000);
  assert.equal(out.exitedNow.length, 0);
  // reconnect: new epoch forgets what was seen before
  follow.observe(snap(claude('P', 'sess-N'), child), 1, true, 4000);
  out = follow.observe(snap(shell('P'), child), 2, true, 5000);
  assert.equal(out.exitedNow.length, 0);
  // disabled (restart window) forgets too
  follow.observe(snap(claude('P', 'sess-N'), child), 2, true, 6000);
  out = follow.observe(snap(shell('P'), child), 2, false, 7000);
  assert.equal(out.exitedNow.length, 0);
  // tab closed
  follow.observe(snap(claude('P', 'sess-N'), child), 2, true, 8000);
  out = follow.observe(snap(child), 2, true, 9000);
  assert.equal(out.exitedNow.length, 0);
});

test('a new agent started in the exited pane drops the marker', () => {
  const follow = new ExitFollow();
  follow.observe(snap(claude('P', 'sess-P')), 1, true, 0);
  follow.observe(snap(shell('P')), 1, true, 1000);
  const out = follow.observe(snap(claude('P', 'sess-X', { exited_session: 'sess-P' })), 1, true, 2000);
  assert.equal(follow.exited.size, 0);
  assert.deepEqual(out.tokens, [{ pane_id: 'p-P', source: 'custom:exit-follow', tokens: { exited_session: null } }]);
});

test('state survives a watcher restart', () => {
  const follow = new ExitFollow();
  follow.observe(snap(claude('P', 'sess-P')), 1, true, 0);
  follow.observe(snap(shell('P')), 1, true, 1000);
  follow.recordParked(agy('c', 'agy-1'), 'sess-P');
  const again = new ExitFollow(JSON.parse(JSON.stringify(follow)));
  assert.equal(again.exited.get('sess-P').pane_id, 'p-P');
  assert.equal(again.parked.get('term-c').parent, 'sess-P');
});
