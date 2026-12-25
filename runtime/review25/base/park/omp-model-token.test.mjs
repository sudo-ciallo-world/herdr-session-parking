import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';

test('current model updates without a message; unchanged values are silent; reload owns one timer', async () => {
  const name = `parking-model-test-${process.pid}`;
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), name);
  const requests = [];
  let rejectReports = false;
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let text = '';
    socket.on('data', chunk => {
      text += chunk;
      if (text.includes('\n')) {
        requests.push(JSON.parse(text));
        socket.end(rejectReports ? '{"error":{"message":"test outage"}}\n' : '{"result":{}}\n');
      }
    });
  });
  await new Promise(resolve => server.listen(endpoint, resolve));
  process.env.HERDR_ENV = '1';
  process.env.HERDR_PANE_ID = 'TEST:p1';
  process.env.HERDR_SOCKET_PATH = process.platform === 'win32' ? name : endpoint;
  const file = pathToFileURL(path.join(os.homedir(), '.omp/agent/extensions/herdr-omp-model-token.ts'));
  const mod = await import(file);
  let current = { id: 'deepseek-v4-flash', provider: 'TEST' };
  let effort = 'high';
  let persisted = 0;
  const ctx = { hasUI: true, models: { current: () => current },
    model: { id: 'NEXT-not-current' },
    sessionManager: { getSessionFile: () => 'TEST.jsonl', ensureOnDisk: async () => { persisted++; } } };
  const handlers = new Map();
  const api = { on: (name, fn) => handlers.set(name, fn), getThinkingLevel: () => effort };
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    mod.default(api);
    await handlers.get('session_start')({}, ctx);
    await pause(50);
    assert.equal(requests.at(-1).params.tokens.short_model, 'deepseek');
    const count = requests.length;
    await pause(550);
    assert.equal(requests.length, count);
    current = { id: 'gemini-3.8-flash', provider: 'TEST' };
    effort = 'medium';
    await pause(650);
    assert.equal(requests.at(-1).params.tokens.short_model, 'gemini');
    assert.equal(requests.at(-1).params.tokens.omp_thinking, 'medium');
    assert.equal(requests.at(-1).params.tokens.omp_current_model, 'TEST/gemini-3.8-flash');
    const slot = Symbol.for('herdr.omp-model-observer');
    const old = globalThis[slot];
    mod.default(api);
    assert.notEqual(globalThis[slot], old);
    assert.equal(old._destroyed, true);
    await handlers.get('session_start')({}, ctx);
    await pause(50);
    assert.equal(persisted, 2);
    assert.equal(requests.at(-1).params.tokens.short_model, 'gemini');
    assert.deepEqual(mod.harnessTokens({}, ['omp', '--plan-yolo']),
      { harness_omp: '', harness_ompplan: 'ompplan' });
    rejectReports = true;
    current = { id: 'deepseek-v4-flash', provider: 'TEST' };
    await pause(650);
    const failedCount = requests.length;
    rejectReports = false;
    await pause(650);
    assert.ok(requests.length > failedCount, 'failed report must retry unchanged settings');
    assert.equal(requests.at(-1).params.tokens.short_model, 'deepseek');
    const recoveredCount = requests.length;
    await pause(550);
    assert.equal(requests.length, recoveredCount, 'successful unchanged report stays silent');
  } finally {
    handlers.get('session_shutdown')();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});
