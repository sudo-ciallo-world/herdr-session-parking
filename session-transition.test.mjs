import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexBackground, codexBackground, requestedMove, transition } from './session-transition.mjs';
import { MovementState } from './movement-state.mjs';
import { childRunningPanes } from './spawn-links.mjs';
import { errorLabel } from './parking-policy.mjs';
import { ExitFollow } from './exit-follow.mjs';

const pane = { agent: 'claude', agent_status: 'idle', pane_id: 'p', tab_id: 't',
  terminal_id: 'term', agent_session: { agent: 'claude', value: 'session' } };
test('only a matching move and crossing can request parking, including a delayed event', () => {
  const m = new MovementState();
  const above = { pane, above: true }, below = { pane, below: true };
  const move = [{ event: 'tab.moved', data: { tab_id: 't' } }];
  assert.equal(requestedMove(undefined, above, move), false);
  m.settle(new Map([['term', below]]));
  assert.equal(requestedMove(m.before('term', above, 1), above, []), false);
  m.settle(new Map([['term', above]]));
  assert.equal(requestedMove(m.before('term', above, 2), above, move), true);
  assert.equal(requestedMove(m.before('term', above, 6000), above, move), false);
  assert.equal(requestedMove(below, above, [{event:'tab.moved',data:{tab_id:'separator'}}]), false);
});
test('own background is not a child, status label cannot reset a deferred check', () => {
  const busy = new Set(['p']);
  assert.equal(childRunningPanes({ panes: [pane] }, busy, false).size, 0);
  const item = {};
  assert.equal(transition(item, pane, false, true).command, 'auto-park-hung');
  item.retry_at = 100;
  assert.equal(transition(item, { ...pane, tokens: { parking_hold: 'wait' } }, false, true, 80).action, 'defer');
  assert.equal(transition(item, pane, true, true, 90).action, 'wait');
  assert.equal(transition(item, pane, false, false, 91).action, 'park');
  assert.match(errorLabel('Claude composer border is missing'), /读不到/);
});
test('an in-flight park is not a parent exit', () => {
  const x = new ExitFollow();
  x.observe({ panes: [pane] }, 1, true);
  const shell = { ...pane, agent: null, agent_session: null };
  assert.deepEqual(x.observe({ panes: [shell] }, 1, true, 1, new Set(['term'])).exitedNow, []);
});
test('Codex footer clears after the real terminal ends, idle panes are not rescanned', async () => {
  let banner = '1 background terminal running · /ps to view · /stop to close';
  assert.equal(codexBackground(banner + '\nanswer\n› text\n\nfooter'), true);
  assert.equal(codexBackground('answer\n› ' + banner), false);
  const busy = new CodexBackground();
  let reads = 0;
  const pipe = { call: async () => { reads++; return { read: { text: `${banner}\n\n› Ask Codex to do anything` } }; } };
  const scan = async now => {
    const set = new Set();
    await busy.observe(pipe, { panes: [{ ...pane, agent: 'codex' }] }, set, now);
    return set.has('p');
  };
  assert.equal(await scan(1), true);
  banner = '';
  assert.equal(await scan(2000), true);
  assert.equal(await scan(3100), false);
  assert.equal(await scan(9000), false);
  assert.equal(reads, 2);
});
