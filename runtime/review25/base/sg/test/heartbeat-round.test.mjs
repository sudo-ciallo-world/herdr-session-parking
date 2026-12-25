import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { herdrReader } from '../herdr-feed.mjs';

// 12-04: cachebeat makes an idle Claude pane "work" for 1-2 s every ~50 min without writing a reply.
test('a 2-second working blip with no new messages is not a reply', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sg-heartbeat-'));
  let now = Date.now();
  const store = new Store(join(root, 'test.sqlite'), { clock: () => now });
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  const row = { id: 'test-heartbeat', agent: 'zzz-test', title: 'TEST ONLY', paneId: 'pane', sessionId: 'native', terminalId: 'term' };
  const feed = herdrReader({ store, request: async () => { throw new Error('TEST ONLY offline'); } });
  t.after(() => feed.close());
  const push = state => feed.inventory({ complete: true, observedAt: now, sessions: [{ ...row, state }] });
  const sessionRow = () => store.db.prepare("SELECT data FROM sessions WHERE json_extract(data,'$.paneId')='pane'").get();

  await push('idle');
  now += 3600e3;
  await push('working');
  now += 1500;
  await push('idle');
  assert.equal(store.panelSidebar().pending.length, 0);
  const after = JSON.parse(sessionRow().data);
  assert.ok(!(after.latestReplyAt >= now - 2000), 'heartbeat must not bump latestReplyAt');

  now += 3600e3;
  await push('working');
  now += 60e3;
  await push('idle');
  assert.match(store.panelSidebar().pending[0].preview, /未读到回复原文/);
});
