// Read-only observation of the real sidebar metadata, including short-lived updates.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const socketPath = process.env.HERDR_SOCKET_PATH;
assert.ok(socketPath, 'Run from the target Herdr environment');
const pipe = new HerdrPipe({ pipePath: socketPath.startsWith('\\\\.\\pipe\\')
  ? socketPath : '\\\\.\\pipe\\' + socketPath });
const initial = (await pipe.call('pane.list')).panes;
const children = initial.filter(p => p.tokens?.spawned_by &&
  p.display_agent?.startsWith('\u2570 ') && p.agent === 'codex');
assert.ok(children.length, 'No active child Agents to observe');
const ids = new Set(children.map(p => p.pane_id));
const result = {
  started_at: new Date().toISOString(),
  duration_ms: 75000,
  panes: children.map(p => ({ pane_id: p.pane_id, terminal_id: p.terminal_id,
    session_id: p.agent_session?.value, parent: p.tokens.spawned_by })),
  snapshots: 0, events: 0, violations: [], transitions: [],
};
const previous = new Map();
const observe = (pane, source) => {
  if (!ids.has(pane.pane_id)) return;
  const entry = result.panes.find(p => p.pane_id === pane.pane_id);
  if (pane.terminal_id !== entry.terminal_id ||
      pane.agent_session?.value !== entry.session_id) {
    result.violations.push({ source, pane_id: pane.pane_id, reason: 'identity_changed' });
    return;
  }
  if (source === 'event') result.events++;
  const title = pane.title || '';
  const indented = title.startsWith('\u2800\u2800');
  if (!indented) result.violations.push({
    at: new Date().toISOString(), source, pane_id: pane.pane_id,
    reason: 'indent_missing', title,
  });
  if (previous.get(pane.pane_id) !== title) {
    result.transitions.push({ at: new Date().toISOString(), source,
      pane_id: pane.pane_id, title, indented });
    previous.set(pane.pane_id, title);
  }
};
const stream = pipe.subscribe([{ type: 'pane.updated' }], {
  onEvent: message => { if (message.data?.pane) observe(message.data.pane, 'event'); },
});
try {
  const deadline = Date.now() + result.duration_ms;
  while (Date.now() < deadline) {
    const panes = (await pipe.call('pane.list')).panes;
    result.snapshots++;
    for (const pane of panes) observe(pane, 'snapshot');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(stream.connected, 'Event subscription must remain connected');
  const final = (await pipe.call('pane.list')).panes;
  assert.ok([...ids].every(id => final.some(p => p.pane_id === id)),
    'A child disappeared during observation');
  result.passed = result.violations.length === 0;
} finally {
  stream.close();
  result.finished_at = new Date().toISOString();
  fs.writeFileSync(path.join(root, 'runtime', 'child-title-stability-20261030.json'),
    JSON.stringify(result, null, 2) + '\n');
}
console.log(JSON.stringify(result, null, 2));
assert.equal(result.passed, true, 'Child title indentation changed');
