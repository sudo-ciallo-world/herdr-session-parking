import { DatabaseSync } from 'node:sqlite';
import { Store } from '../store.mjs';
import { applyInteraction, applySource } from '../interaction.mjs';

const production = new DatabaseSync(new URL('../.runtime/sg.sqlite3', import.meta.url), { readOnly: true });
const sizes = Object.fromEntries(['sessions', 'messages', 'rewards'].map(table =>
  [table, production.prepare(`SELECT count(*) n FROM ${table} WHERE deleted=0`).get().n]));
production.close();
for (const scale of [1, 10]) {
  const store = new Store(':memory:');
  try {
    const rows = (entity, count, data) => {
      for (let start = 0; start < count; start += 1000) {
        store.apply(Array.from({ length: Math.min(1000, count - start) }, (_, offset) => {
          const id = `test-${entity}-${start + offset}`;
          return { entity, id, expectedVersion: 0, data: data(id, start + offset) };
        }));
      }
    };
    rows('sessions', sizes.sessions * scale, (id, n) => ({
      source: 'herdr', state: 'closed', nodeId: `session:${id}`, sessionId: `native-${n}`, agent: 'omp',
    }));
    rows('messages', sizes.messages * scale, (id, n) => ({
      sourceId: `test-sessions-${n % (sizes.sessions * scale)}`, role: 'assistant', position: n, text: 'TEST ONLY',
    }));
    rows('rewards', sizes.rewards * scale, id => ({ coreIssued: true, entry: { nodeId: id, units: 1 } }));
    applyInteraction(store, { type: 'SG_CREATE_NODE', id: 'task-new', payload: { id: 'task', type: 'Task', title: 'TEST ONLY' } });
    store.apply([{ entity: 'meta', id: 'graph:bindings', expectedVersion: 0,
      data: { value: { candidate: { taskId: 'task' } } } }]);
    const event = state => applySource(store, { type: 'presence', payload: {
      state, conversationId: 'candidate', source: 'herdr', agent: 'omp', title: 'TEST ONLY',
    } });
    const measure = fn => { const started = performance.now(); fn(); return +(performance.now() - started).toFixed(3); };
    event('working');
    const doneMs = measure(() => event('done'));
    const closeMs = measure(() => event('closed'));
    const complete = id => applyInteraction(store, { id, type: 'SG_COMPLETE_MANUALLY', payload: { nodeId: 'task' } });
    const completionMs = measure(() => complete('complete-first'));
    const duplicateMs = measure(() => complete('complete-again'));
    console.log(JSON.stringify({ scale, sizes, doneMs, closeMs, completionMs, duplicateMs }));
  } finally { store.close(); }
}
