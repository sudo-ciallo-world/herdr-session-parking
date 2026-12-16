import assert from 'node:assert/strict';
import test from 'node:test';
import { agentKind, parkingAction } from './parking-policy.mjs';

const pane = (agent, agent_status = 'idle', session = true) => ({
  agent, agent_status, agent_session: session ? { agent, value: 'session' } : undefined,
});

test('phone, TaskQuay and manual Codex use the same completed-session path', () => {
  for (const name of ['phone-codex-example', 'codex_taskquay_osint', undefined]) {
    assert.equal(parkingAction({ ...pane('codex'), name }), 'park');
  }
  assert.equal(agentKind({
    ...pane('phone-codex-example'), agent_session: { agent: 'codex', value: 'session' },
  }), 'codex');
});

test('waiting for a reply stays interactive until safe to park', () => {
  for (const agent of ['codex', 'omp', 'pi', 'claude', 'agy', 'opencode']) {
    assert.equal(parkingAction(pane(agent, 'blocked')), 'wait', agent);
  }
});

test('missing resume adapters wait; a fresh Codex reaches native preflight', () => {
  for (const agent of ['pi', 'gemini', 'agy', 'opencode', 'new-agent']) {
    assert.equal(parkingAction(pane(agent)), 'wait', agent);
  }
  assert.equal(parkingAction(pane('codex', 'idle', false)), 'park');
});

test('Claude and OMP completion uses a real resume adapter before stopping', () => {
  for (const agent of ['codex', 'omp', 'claude']) {
    for (const state of ['idle', 'done']) {
      assert.equal(parkingAction(pane(agent, state)), 'park');
    }
    assert.equal(parkingAction(pane(agent, 'idle', false)), 'park');
  }
});

test('running or unknown states wait without interrupting work', () => {
  for (const agent of ['codex', 'omp', 'pi', 'claude']) {
    assert.equal(parkingAction(pane(agent, 'working')), 'wait');
    assert.equal(parkingAction(pane(agent, 'unknown')), agent === 'codex' ? 'park' : 'wait');
  }
});

test('ordinary shells, divider rows and already parked sessions are not new requests', () => {
  assert.equal(parkingAction({ agent_status: 'idle' }), 'ignore');
  assert.equal(parkingAction(pane('maki')), 'ignore');
  assert.equal(parkingAction({ ...pane('codex'), tokens: { session_parked: 'true' } }), 'ignore');
});
