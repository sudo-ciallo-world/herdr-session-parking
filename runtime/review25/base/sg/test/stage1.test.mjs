import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, appendFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, DAY } from '../store.mjs';
import { Journal, journalName } from '../journal.mjs';
import { makeServer } from '../server.mjs';
import { takeSnapshot } from '../snapshots.mjs';
import { restore } from '../restore.mjs';
import { archiveBatch, coldPath } from '../watchdog.mjs';
import { applyInteraction, findCards } from '../interaction.mjs';

const op = (id, expectedVersion = 0, data = {}) => ({ entity: 'nodes', id, expectedVersion, data: { id, ...data } });
const open = (clock = Date.now) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-'));
  const path = join(dir, 'store.sqlite3');
  const journalDirectory = join(dir, 'journal'), journal = new Journal(journalDirectory);
  return { dir, path, journalDirectory, journal, store: new Store(path, { journal, clock }) };
};

test('version conflict is local to one row; undo keeps newer user edits', () => {
  const { store } = open();
  try {
    store.apply([op('a'), op('b'), op('c')]);
    store.apply([op('a', 1, { title: 'manual' })]);
    const result = store.apply([op('a', 1, { title: 'bad' }), op('b', 1, { title: 'AI' }), op('c', 1, { title: 'AI' })], { groupId: 'round' });
    assert.deepEqual(result.results.map(x => x.ok), [false, true, true]);
    assert.equal(result.results[0].reason, 'version_conflict');
    assert.equal(store.row('nodes', 'a').data.title, 'manual');
    store.apply([op('c', 2, { title: 'manual after run' })]);
    assert.deepEqual(store.undoGroup('round').results.map(x => x.ok), [true, false]);
    assert.equal(store.row('nodes', 'b').data.title, undefined);
    assert.equal(store.row('nodes', 'c').data.title, 'manual after run');
    assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 1);
    assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  } finally { store.close(); }
});

test('undo by card and by timestamp uses the recorded boundary', () => {
  let time = 1_800_000_000_000;
  const { store } = open(() => time);
  try {
    store.apply([op('a', 0, { title: 'original A' }), op('b', 0, { title: 'original B' })]);
    const first = time;
    time += 5000;
    store.apply([op('a', 1, { title: 'edited A' }), op('b', 1, { title: 'edited B' })]);
    time += 5000;
    assert.equal(store.undoCard('a', first).results[0].ok, true);
    assert.equal(store.row('nodes', 'a').data.title, 'original A');
    assert.equal(store.row('nodes', 'b').data.title, 'edited B');
    assert.equal(store.undoSince(first, 4), null);
    assert.equal(store.undoSince(first, store.now().seq).results.length, 2);
    assert.equal(store.row('nodes', 'b').data.title, 'original B');
  } finally { store.close(); }
});

test('warm visible tree updates only committed nodes and connected edges', () => {
  const { store } = open();
  try {
    store.apply([op('a'), op('b', 0, { status: 'completed' }), { entity: 'edges', id: 'e', expectedVersion: 0, data: { from: 'a', to: 'b', source: { legacy: true } } }]);
    assert.deepEqual(store.tree().nodes.map(x => x.id), ['a']);
    assert.equal(store.tree().edges.length, 0);
    const wire = () => JSON.parse(Buffer.concat(store.treeWire()));
    assert.deepEqual(wire(), store.tree());
    store.apply([op('b', 1, { status: 'waiting' })]);
    assert.deepEqual(store.tree().nodes.map(x => x.id), ['a', 'b']);
    assert.deepEqual(store.tree().edges.map(x => x.id), ['e']);
    assert.deepEqual(wire(), store.tree());
    store.apply([op('a', 1, { visible: false })]);
    assert.deepEqual(store.tree().nodes.map(x => x.id), ['b']);
    assert.equal(store.tree().edges.length, 0);
    assert.deepEqual(wire(), store.tree());
  } finally { store.close(); }
});

test('snapshot plus external journal restores the requested transaction, not future writes', async () => {
  let time = 1_800_000_000_000;
  const { dir, path, journalDirectory, store, journal } = open(() => time);
  const directory = join(dir, 'snapshots'), target = join(dir, 'restored.sqlite3');
  try {
    store.apply([op('a', 0, { title: 'first' })]);
    const snapshot = await takeSnapshot(path, directory);
    assert.equal(snapshot.seq, 1);
    time += 3_600_000;
    store.apply([op('a', 1, { title: 'before target' }), op('b')]);
    const wanted = time;
    time += 5000;
    store.apply([op('a', 2, { title: 'after target' })]);
    assert.equal(journal.lastSeq(), 4);
    const info = await restore({ directory, journalDirectory, target, at: wanted });
    assert.equal(info.seq, 3);
    const restored = new Store(target);
    try {
      assert.equal(restored.row('nodes', 'a').data.title, 'before target');
      assert.equal(restored.row('nodes', 'b').version, 1);
    } finally { restored.close(); }
    await assert.rejects(restore({ directory, journalDirectory, target, at: wanted }), { code: 'EEXIST' });
    const dayFile = join(journalDirectory, journalName(time));
    appendFileSync(dayFile, '{"seq":5,"broke');
    assert.equal(journal.lastSeq(), 4);
    assert.equal(readFileSync(dayFile).at(-1), 10);
  } finally { store.close(); }
});

test('a failed external append is repaired on restart and the original receipt can be retried', () => {
  const { path, journal, store } = open();
  const receipt = { id: 'retry-one', hash: 'same-payload' }, row = op('versioned', 0, { title: 'once' });
  const append = journal.append.bind(journal);
  journal.append = () => { throw new Error('test drive unavailable'); };
  try { assert.throws(() => store.apply([row], { receipt }), /drive unavailable/); }
  finally { store.close(); }
  journal.append = append;
  const reopened = new Store(path, { journal: new Journal(journal.dir) });
  try {
    assert.equal(reopened.row('nodes', 'versioned').version, 1);
    assert.equal(journal.lastSeq(), 1);
    assert.equal(reopened.apply([row], { receipt }).seq, 1);
    assert.equal(reopened.now().seq, 1);
    const text = readFileSync(join(journal.dir, journal.files()[0]), 'utf8').trim();
    assert.equal(text.split('\n').length, 1);
  } finally { reopened.close(); }
});

test('durable external journal replays a lost WAL transaction and its HTTP receipt', () => {
  const { store, dir, journalDirectory } = open();
  try {
    store.apply([op('a')], { receipt: { id: 'operation-one', hash: 'test-hash' } });
  } finally { store.close(); }
  const recovered = new Store(join(dir, 'after-power-loss.sqlite3'), { journal: new Journal(journalDirectory) });
  try {
    assert.equal(recovered.row('nodes', 'a').version, 1);
    assert.equal(recovered.apply([op('a')], { receipt: { id: 'operation-one', hash: 'test-hash' } }).results[0].version, 1);
  } finally { recovered.close(); rmSync(dir, { recursive: true }); }
});

test('archive watchdog verifies a cold copy before removing only old accepted cards', () => {
  const now = Date.now(), { path, store, dir } = open(() => now), cold = join(dir, 'cold');
  try {
    store.apply([op('old', 0, { title: 'Old test card', status: 'completed', acceptedAt: now - 31 * DAY }),
      op('new', 0, { status: 'completed', acceptedAt: now - 29 * DAY }),
      op('resolved', 0, { status: 'unfinished', nodeStatus: 'resolved' })]);
    assert.deepEqual(archiveBatch(store, cold, { limit: statSync(path).size }), { overLimit: false, archived: 0 });
    let notice;
    assert.deepEqual(archiveBatch(store, cold, { limit: 1, notify: value => { notice = value; } }), { overLimit: true, archived: 1 });
    assert.equal(notice.archived, 1);
    assert.equal(JSON.parse(readFileSync(coldPath(cold, 'old'))).data.acceptedAt, now - 31 * DAY);
    assert.equal(store.row('nodes', 'old').data, null);
    assert.equal(store.row('nodes', 'new').data.status, 'completed');
    assert.equal(store.row('nodes', 'resolved').data.nodeStatus, 'resolved');
    assert.deepEqual(findCards(store, 'Old test card', false).cards, []);
    const [archived] = findCards(store, 'Old test card', true).cards;
    assert.equal(archived.id, 'old');
    const restored = applyInteraction(store, { type: 'SG_RESTORE_ACCEPTED', id: 'restore-cold-test',
      payload: { nodeId: 'old', expectedVersion: archived.version } }, { coldDirectory: cold });
    assert.equal(restored.ok, true);
    assert.equal(store.row('nodes', 'old').data.status, 'unfinished');
    assert.equal(findCards(store, 'Old test card', true).cards.length, 1);
  } finally { store.close(); rmSync(dir, { recursive: true }); }
});

test('force-killing a busy HTTP writer preserves every acknowledged mutation and receipt', { timeout: 25_000 }, async () => {
  const { dir, store, path, journalDirectory } = open();
  store.close();
  const worker = fileURLToPath(new URL('./http-crash.mjs', import.meta.url));
  const cp = spawn(process.execPath, [worker, path, journalDirectory], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const done = once(cp, 'exit'), lines = createInterface({ input: cp.stdout });
  const read = lines[Symbol.asyncIterator](), acknowledged = [];
  try {
    const port = Number((await read.next()).value);
    assert.ok(port);
    const send = (id, ops) => fetch(`http://127.0.0.1:${port}/operation`, { method: 'POST',
      headers: { 'X-Session-Graph-Token': 'test-only-token-not-a-credential' },
      body: JSON.stringify({ id, ops }), signal: AbortSignal.timeout(10_000) }).then(async response => {
      assert.equal(response.status, 200);
      return response.json();
    });
    for (let i = 0; i < 48; i++) {
      const result = await send(`ok:${i}`, [op(`acknowledged:${i}`, 0, { title: `write ${i}` })]);
      assert.equal(result.results[0].ok, true);
      acknowledged.push(result);
    }
    const inFlight = send('in-flight', [op('partial')]).catch(error => error);
    assert.equal((await read.next()).value, 'uncommitted');
    cp.kill('SIGKILL');
    await done;
    assert.ok(await inFlight instanceof Error);
    const reopened = new Store(path, { journal: new Journal(journalDirectory) });
    try {
      assert.equal(reopened.now().seq, acknowledged.length);
      for (const [i, result] of acknowledged.entries()) {
        assert.equal(reopened.row('nodes', `acknowledged:${i}`).data.title, `write ${i}`);
        assert.deepEqual(JSON.parse(reopened.getReceipt.get(`ok:${i}`).result), result);
      }
      assert.equal(reopened.row('nodes', 'partial'), null);
      assert.equal(reopened.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { reopened.close(); }
  } finally {
    lines.close();
    if (cp.exitCode === null && cp.signalCode === null) cp.kill();
    await done;
    rmSync(dir, { recursive: true });
  }
});

test('kill a process after it writes pages and before COMMIT', { timeout: 15_000 }, async () => {
  const { dir, path, store, journal } = open();
  store.apply([op('keep', 0, { title: 'committed' })]);
  store.close();
  const worker = new URL('./mid-transaction.mjs', import.meta.url);
  const cp = spawn(process.execPath, [fileURLToPath(worker), path], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const exit = once(cp, 'exit');
    const token = await Promise.race([once(cp.stdout, 'data'), exit.then(([code]) => { throw Error(`writer exited before transaction: ${code}`); })]);
    assert.match(String(token[0]), /uncommitted/);
    cp.kill('SIGKILL');
    await exit;
    const reopened = new Store(path, { journal });
    try {
      assert.equal(reopened.now().seq, 1);
      assert.equal(reopened.row('nodes', 'keep').data.title, 'committed');
      assert.equal(reopened.row('nodes', 'partial:0'), null);
      assert.equal(reopened.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { reopened.close(); }
  } finally { if (cp.exitCode === null && cp.signalCode === null) cp.kill(); }
});

async function firstEvent(response, expected = 1) {
  const reader = response.body.getReader(), decode = new TextDecoder(), events = [];
  let buffer = '';
  try {
    while (events.length < expected) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decode.decode(value, { stream: true });
      for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
        const raw = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (raw.startsWith(':')) continue;
        events.push({ kind: /(?:^|\n)event: (.+)/.exec(raw)?.[1], value: JSON.parse(/(?:^|\n)data: (.+)/.exec(raw)[1]) });
      }
    }
    return events;
  } finally { await reader.cancel(); }
}

test('SSE resumes from since with no gap or duplicate; old sequence resets; operation retry is idempotent', { timeout: 15_000 }, async () => {
  let now = Date.now();
  const { store } = open(() => now);
  const token = 'test-only-token-not-a-credential';
  const server = makeServer({ store, token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}) => fetch(base + path, { ...options, signal: AbortSignal.timeout(3000),
    headers: { 'X-Session-Graph-Token': token, ...options.headers } });
  try {
    const ops = JSON.stringify({ id: 'unique', ops: [op('a')] });
    const first = await (await request('/operation', { method: 'POST', body: ops })).json();
    assert.equal(first.seq, 1);
    assert.deepEqual(await (await request('/operation', { method: 'POST', body: ops })).json(), first);
    const events = await firstEvent(await request('/changes?since=0'));
    assert.equal(events[0].value.seq, 1);
    store.apply([op('b'), op('c')]);
    assert.deepEqual((await firstEvent(await request('/changes?since=1'), 2)).map(e => e.value.seq), [2, 3]);
    const ticket = await (await request('/stream-ticket', { method: 'POST' })).json();
    const stream = () => fetch(base + '/changes?since=2&ticket=' + ticket.ticket, { signal: AbortSignal.timeout(3000) });
    assert.equal((await firstEvent(await stream()))[0].value.id, 'c');
    assert.equal((await stream()).status, 401);
    now += 31 * DAY;
    assert.equal(store.trim(), 3);
    assert.equal((await firstEvent(await request('/changes?since=1')))[0].kind, 'reset');
    assert.equal((await (await request('/tree')).json()).nodes.length, 3);
    assert.deepEqual((await (await request('/tree?projection=compact')).json()).nodes.map(x => x.id), ['a', 'b', 'c']);
    assert.equal((await (await request('/node?id=a')).json()).data.id, 'a');
    assert.equal((await request('/tree', { headers: { Origin: 'https://other.test' } })).status, 403);
  } finally { server.close(); server.closeAllConnections(); await once(server, 'close'); store.close(); }
});

test('extension stream ticket works when the browser drops Origin on the EventSource GET', { timeout: 15_000 }, async () => {
  const { store } = open();
  const token = 'test-only-token-not-a-credential';
  const extension = 'chrome-extension://test-only-extension';
  const server = makeServer({ store, token, allowedOrigin: extension });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const ticket = async () => (await (await fetch(base + '/stream-ticket', { method: 'POST',
    headers: { 'X-Session-Graph-Token': token, Origin: extension }, signal: AbortSignal.timeout(3000) })).json()).ticket;
  const stream = (key, headers = {}) => fetch(`${base}/changes?since=0&ticket=${key}`, { headers, signal: AbortSignal.timeout(3000) });
  try {
    store.apply([op('a')]);
    const first = await ticket();
    assert.equal((await firstEvent(await stream(first)))[0].value.id, 'a');   // no Origin: accepted
    assert.equal((await stream(first)).status, 401);                          // still single use
    assert.equal((await stream(await ticket(), { Origin: 'https://other.test' })).status, 403);
  } finally { server.close(); server.closeAllConnections(); await once(server, 'close'); store.close(); }
});
