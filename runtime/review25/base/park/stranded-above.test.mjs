import test from 'node:test';
import assert from 'node:assert/strict';
import { strandedAbove } from './stranded-above.mjs';

function pane(id, extra = {}) {
  return {
    pane_id: `w8:${id}`, tab_id: `w8:t${id}`, terminal_id: `term_${id}`, workspace_id: 'w8',
    agent: 'claude', agent_status: 'idle', agent_session: { value: `session-${id}` }, tokens: {},
    ...extra,
  };
}

function setup(panes, aboveIds) {
  const snapshot = { panes, tabs: panes.map(item => ({ tab_id: item.tab_id, workspace_id: 'w8' })) };
  const positions = new Map(panes.map(item => [item.terminal_id,
    { pane: item, above: aboveIds.includes(item.pane_id), below: !aboveIds.includes(item.pane_id) }]));
  return { snapshot, positions };
}

test('idle live session above the line without a request is stranded', () => {
  const { snapshot, positions } = setup([pane('a'), pane('b')], ['w8:a']);
  const found = strandedAbove(snapshot, positions, new Map(), new Set());
  assert.deepEqual(found.map(item => item.pane.pane_id), ['w8:a']);
});

test('already parked, pending, busy, done and below-line sessions are left alone', () => {
  const panes = [
    pane('parked', { agent: 'parked-claude', tokens: { session_parked: 'true' } }),
    pane('pending'),
    pane('working', { agent_status: 'working' }),
    pane('done', { agent_status: 'done' }),
    pane('blocked', { agent_status: 'blocked' }),
    pane('below'),
    pane('shell', { agent: undefined, agent_session: undefined }),
    pane('agy', { agent: 'agy' }),
  ];
  const above = panes.filter(item => item.pane_id !== 'w8:below').map(item => item.pane_id);
  const { snapshot, positions } = setup(panes, above);
  const pending = new Map([['term_pending', {}]]);
  assert.deepEqual(strandedAbove(snapshot, positions, pending, new Set()), []);
});

test('spawned children follow their parent instead of being requested on their own', () => {
  const parent = pane('parent', { tab_id: 'w8:tparent' });
  const child = pane('child', { tab_id: 'w8:tchild', tokens: { spawned_by: 'session-parent' } });
  const { snapshot, positions } = setup([parent, child], ['w8:parent', 'w8:child']);
  const found = strandedAbove(snapshot, positions, new Map(), new Set());
  assert.deepEqual(found.map(item => item.pane.pane_id), ['w8:parent']);
});

test('a parent whose child is still running waits', () => {
  const { snapshot, positions } = setup([pane('a')], ['w8:a']);
  assert.deepEqual(strandedAbove(snapshot, positions, new Map(), new Set(['w8:a'])), []);
});
