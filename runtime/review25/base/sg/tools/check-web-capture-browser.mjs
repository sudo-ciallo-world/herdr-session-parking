import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeServer } from '../server.mjs';
import { Store } from '../store.mjs';

const endpoint = 'http://127.0.0.1:9222/json/';
const extension = 'C:/Users/user/Downloads/拓展/ChatGPT-Session-Graph';
const token = 'TEST-ONLY-web-capture-isolated';
const temp = mkdtempSync(join(tmpdir(), 'sg-web-capture-'));
const testId = `TEST_ONLY_${randomUUID()}`;
const testUrl = `https://claude.ai/chat/${testId}`;
const publicKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' });
const predictedId = createHash('sha256').update(publicKey).digest('hex').slice(0, 32)
  .replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
const store = new Store(':memory:');
// Model an already paired and initialized installation.
store.db.prepare('INSERT INTO imports(digest,result) VALUES (?,?)').run('TEST ONLY', '{}');
const server = makeServer({ store, token, allowedOrigin: `chrome-extension://${predictedId}` });
const reports = [];
server.prependListener('request', (req, res) => {
  if (req.headers.origin === `chrome-extension://${predictedId}` || req.method !== 'GET')
    res.once('finish', () => reports.push([req.method, req.url, res.statusCode]));
});
let browser, extensionId, context, settings;
const sockets = [], targets = [];
const json = path => fetch(endpoint + path).then(r => r.json());
async function connect(url) {
  assert.match(url, /^ws:\/\/127\.0\.0\.1:9222\/devtools\//);
  const ws = new WebSocket(url), pending = new Map();
  sockets.push(ws);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const channel = {
    send(method, params, sessionId) {
      return new Promise((resolve, reject) => {
        const key = ++id;
        const timer = setTimeout(() => { pending.delete(key); reject(Error(`${method} timeout`)); }, 12000);
        pending.set(key, packet => {
          clearTimeout(timer);
          packet.error ? reject(Error(packet.error.message)) : resolve(packet.result);
        });
        ws.send(JSON.stringify({ id: key, method, params, sessionId }));
      });
    },
    async eval(expression, step = 'script', sessionId) {
      const packet = await channel.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
        .catch(error => { throw Error(`${step}: ${error.message}`); });
      if (packet.exceptionDetails) throw Error(packet.exceptionDetails.exception?.description ?? packet.exceptionDetails.text);
      return packet.result.value;
    },
  };
  ws.onmessage = e => {
    const packet = JSON.parse(e.data);
    if (packet.id) { pending.get(packet.id)?.(packet); pending.delete(packet.id); }
    else channel.event?.(packet);
  };
  return channel;
}
async function until(fn, name, seconds = 20) {
  const deadline = Date.now() + seconds * 1000;
  do {
    const value = await fn();
    if (value) return value;
    await delay(200);
  } while (Date.now() < deadline);
  throw Error(name);
}
async function open(url) {
  const { targetId } = await browser.send('Target.createTarget', { url, background: true });
  targets.push(targetId);
  return attach(targetId, true);
}
async function attach(targetId, page = false) {
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  if (page) await browser.send('Page.setWebLifecycleState', { state: 'active' }, sessionId);
  return { eval: (expr, step) => browser.eval(expr, step, sessionId) };
}
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const get = async path => {
    const response = await fetch(url + path, { headers: { 'X-Session-Graph-Token': token } });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.json();
  };
  for (const entry of readdirSync(extension, { withFileTypes: true })) {
    if (entry.name === 'icons' || entry.isFile() && !/^(test|reload-token)|\.before-/.test(entry.name) &&
        /\.(js|css|html|json)$/.test(entry.name))
      cpSync(join(extension, entry.name), join(temp, entry.name), { recursive: entry.isDirectory() });
  }
  const path = join(temp, 'core-client.js');
  writeFileSync(path, readFileSync(path, 'utf8').replace('http://127.0.0.1:8789', url)
    .replace('let credential, failures', `let credential = ${JSON.stringify(token)}, failures`));
  const manifest = join(temp, 'manifest.json'), config = JSON.parse(readFileSync(manifest, 'utf8'));
  config.name = 'TEST ONLY SG web capture';
  config.key = publicKey.toString('base64');
  for (const command of Object.values(config.commands ?? {})) {
    delete command.suggested_key;
    delete command.global;
  }
  config.incognito = 'spanning';
  config.content_scripts = config.content_scripts.filter(script => script.matches.includes('https://claude.ai/*'))
    .map(script => ({ ...script, matches: [testUrl] }));
  const sources = join(temp, 'web-source.js');
  const sourceFile = readFileSync(sources, 'utf8');
  const scoped = sourceFile.replace(/export const WEB_CHAT_PATTERNS\s*=\s*\[[^\]]*\]/,
    `export const WEB_CHAT_PATTERNS = [${JSON.stringify(testUrl)}]`);
  assert.notEqual(scoped, sourceFile);
  writeFileSync(sources, scoped);
  writeFileSync(manifest, JSON.stringify(config));

  browser = await connect((await json('version')).webSocketDebuggerUrl);
  ({ id: extensionId } = await browser.send('Extensions.loadUnpacked', { path: temp, enableInIncognito: true }));
  assert.equal(extensionId, predictedId);
  const control = await open(`chrome-extension://${extensionId}/capture.html`);
  await until(() => control.eval('Boolean(chrome.storage?.local)', 'extension readiness'), 'test extension did not load');
  settings = await open('chrome://extensions/');
  await until(() => settings.eval('Boolean(chrome.developerPrivate?.updateExtensionConfiguration)', 'settings readiness'), 'extension permission settings unavailable');
  const extensionInfo = () => settings.eval(`new Promise(resolve=>chrome.developerPrivate.getExtensionInfo(
    ${JSON.stringify(extensionId)},e=>resolve({state:e?.state,manifestErrors:e?.manifestErrors?.map(x=>x.message),
      runtimeErrors:e?.runtimeErrors?.map(x=>x.message),views:e?.views?.map(x=>x.type)})))`, 'extension diagnostics');
  console.log('Temporary extension:', await extensionInfo());
  console.log('Extension-page loopback:', await control.eval(`fetch(${JSON.stringify(url + '/health')})
    .then(r=>r.status,e=>String(e))`, 'loopback probe'));
  if (!process.argv.includes('--claude-only')) {
  const settingsCall = (method, ...args) => settings.eval(`new Promise((resolve,reject)=>chrome.developerPrivate[${JSON.stringify(method)}](
    ...${JSON.stringify(args)},()=>chrome.runtime.lastError?reject(Error(chrome.runtime.lastError.message)):resolve(true)))`, method);
  const access = hostAccess => settingsCall('updateExtensionConfiguration', { extensionId, hostAccess });
  const badge = () => control.eval('chrome.action.getBadgeText({})', 'icon badge');
  const grants = () => control.eval(`Promise.all(${JSON.stringify(['http://127.0.0.1/*', 'https://chatgpt.com/*', 'https://claude.ai/*'])}
    .map(host=>chrome.permissions.contains({origins:[host]})))`, 'host grants');
  await until(async () => (await grants()).every(Boolean), 'initial host grants');
  await access('ON_SPECIFIC_SITES');
  await settingsCall('addHostPermission', extensionId, 'http://127.0.0.1/*');
  assert.deepEqual(await grants(), [true, false, false]);
  const expected = /网页抓取已停.*chatgpt\.com.*claude\.ai/;
  await until(async () => expected.test((await get('/overlay')).webCaptureWarning), 'core did not receive permission warning', 50);
  assert.equal(await badge(), '!');
  assert.match((await get('/health')).webCaptureWarning, expected);
  await access('ON_ALL_SITES');
  await until(async () => (await get('/overlay')).webCaptureWarning === '', 'permission warning did not clear', 50);
  assert.equal(await badge(), '');
  assert.deepEqual(await grants(), [true, true, true]);
  assert.equal((await get('/health')).webCaptureWarning, '');
  console.log('9222: withheld host access sets !, health and overlay warn; granting access clears all three.');
  }

  ({ browserContextId: context } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true }));
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', background: true, browserContextId: context });
  targets.push(targetId);
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => browser.send(method, params, sessionId);
  const html = `<!doctype html><meta charset=utf-8><title>TEST ONLY Claude</title><main>
    <div data-message-id="u1"><div data-testid="user-message">TEST ONLY question</div></div>
    <div data-message-id="a1"><div class="font-claude-response">
      <div class="font-claude-response-body">Claude 已回复：TEST ONLY answer<button>Copy</button>
      <div data-testid="thinking-summary">English reasoning: considered several options.</div></div></div></div></main>`;
  browser.event = packet => {
    if (packet.sessionId !== sessionId || packet.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = packet.params;
    const work = request.url === testUrl
      ? page('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(html).toString('base64') })
      : page('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    void work.catch(error => console.error(error.message));
  };
  await page('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await page('Page.navigate', { url: testUrl });
  const body = await until(() => {
    const rows = store.readRows('SELECT id,version,data FROM messages WHERE source=? AND deleted=0', `claude:${testId}`);
    return rows.find(row => row.data.role === 'assistant')?.data.text;
  }, 'Claude reply did not arrive in the isolated core');
  assert.equal(body, 'TEST ONLY answer');
  console.log(`9222: production content scripts and worker captured ${JSON.stringify(body)} from intercepted TEST ONLY Claude HTML.`);
} catch (error) {
  if (settings && extensionId) console.error('Extension diagnostics:', await settings.eval(`new Promise(resolve=>
    chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extensionId)},e=>resolve({
      state:e?.state,manifestErrors:e?.manifestErrors?.map(x=>x.message),
      runtimeErrors:e?.runtimeErrors?.map(x=>x.message),views:e?.views?.map(x=>x.type)})))`).catch(e => e.message));
  console.error('Fixture transport:', JSON.stringify(reports.slice(-20)));
  console.error('Core warning:', store.row('meta', 'notice:web-capture-health')?.data ?? '');
  throw error;
} finally {
  for (const targetId of targets.reverse()) await browser?.send('Target.closeTarget', { targetId }).catch(() => {});
  if (context) await browser?.send('Target.disposeBrowserContext', { browserContextId: context }).catch(() => {});
  if (extensionId) await browser?.send('Extensions.uninstall', { id: extensionId }).catch(() => {});
  for (const ws of sockets) ws.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  store.close();
  rmSync(temp, { recursive: true, force: true });
}
