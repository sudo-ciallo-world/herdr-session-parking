import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { herdrReader } from '../herdr-feed.mjs';

const settle = () => new Promise(resolve => setTimeout(resolve, 60));
test('long scans, missed replies and unreadable transcripts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-catchup-')), store = new Store(join(dir, 'sg.sqlite3'));
  const row = { id: 'herdr:claude:TEST', agent: 'claude', title: 'TEST ONLY long session', paneId: 'p', sessionId: 's', terminalId: 't' };
  const errors = []; let calls = 0, mode = 'ok';
  const request = async (route, body) => {
    calls++;
    if (mode === 'broken') return { sourceError: 'TEST ONLY unreadable', messages: [], cursor: 0 };
    if (calls <= 40) return { scanning: true, messages: [], cursor: 0, revision: 'r' };
    return { messages: [{ id: 'm1', role: 'user', text: 'TEST ONLY hello', capturedAt: 1, locator: { ordinal: 1 } }],
      cursor: 1, revision: 'r', complete: true };
  };
  const list = state => ({ complete: true, sessions: [{ ...row, state }] });
  try {
    const first = herdrReader({ store, request, onError: error => errors.push(error) });
    await first.inventory(list('working')); await settle(); assert.equal(calls, 0);
    // The service was down when the reply finished: the next start reads it although no transition was seen.
    await first.inventory(list('idle')); await settle(); await first.close();
    assert.equal(calls, 41, 'more than 32 scan pages must not end the read');
    const count = () => store.db.prepare("SELECT count(*) n FROM messages WHERE source='herdr:claude:TEST'").get().n;
    assert.equal(count(), 1);
    const second = herdrReader({ store, request, onError: error => errors.push(error) });
    await second.inventory(list('idle')); await settle(); assert.equal(calls, 42);
    await second.inventory(list('idle')); await settle(); assert.equal(calls, 42, 'catch-up runs once per start');
    mode = 'broken';
    for (let i = 0; i < 2; i++) { await second.inventory(list('working')); await second.inventory(list('idle')); await settle(); }
    assert.equal(errors.length, 1); assert.equal(errors[0].code, 'TRANSCRIPT_UNREADABLE');
    await second.close();
  } finally { store.close?.(); rmSync(dir, { recursive: true, force: true }); }
});
