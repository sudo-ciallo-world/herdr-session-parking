import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applySource } from '../interaction.mjs';
import { Store } from '../store.mjs';

test('a web card named only after the page title follows the page title; AI titles stay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-retitle-'));
  const store = new Store(join(dir, 'store.sqlite3'), { clock: () => 1_000 });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const see = (conversationId, title) => applySource(store, { type: 'presence',
    payload: { source: 'web', conversationId, state: 'open', title, url: `https://chatgpt.com/c/${conversationId}` } });
  // Tab switched chats: the new id first arrives with the previous chat's title.
  see('TEST_ONLY_A', 'TEST ONLY previous chat');
  see('TEST_ONLY_A', 'TEST ONLY real chat');
  assert.equal(store.row('nodes', 'session:TEST_ONLY_A').data.title, 'TEST ONLY real chat');
  // An AI-written title is kept.
  see('TEST_ONLY_B', 'TEST ONLY page one');
  const card = store.row('nodes', 'session:TEST_ONLY_B');
  store.apply([{ entity: 'nodes', id: 'session:TEST_ONLY_B', expectedVersion: card.version,
    data: { ...card.data, title: 'TEST ONLY ai title', auto: { title: 'TEST ONLY ai title' } } }]);
  see('TEST_ONLY_B', 'TEST ONLY page two');
  assert.equal(store.row('nodes', 'session:TEST_ONLY_B').data.title, 'TEST ONLY ai title');
});
