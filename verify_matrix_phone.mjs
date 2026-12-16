import { execFile } from 'node:child_process';
import path from 'node:path';
import { SessionCreator } from '../herdr-phone-panel/src/session-create.mjs';

const [exe, session, cwd, workspaceId, harness, label] = process.argv.slice(2);
if (!session.startsWith('park-matrix-') || !process.env.HERDR_SOCKET_PATH?.includes(session)) {
  throw new Error('Refusing to run outside the disposable matrix server');
}
const runner = (args) => new Promise((resolve, reject) => {
  execFile(exe, ['--session', session, ...args], { windowsHide: true, timeout: 95000 },
    (error, stdout) => error ? reject(error) : resolve(stdout));
});
const creator = new SessionCreator({ stateDir: path.join(cwd, 'phone-matrix'),
  remoteMachineIds: [] }, runner);
const result = await creator.create({ operationId: 'verify-' + label, cwd, workspaceId,
  harness, label: 'TEST-PARK-' + label });
if (!result.paneId) throw new Error('Phone creation failed: ' + result.error);
await creator.jobs.get(result.operationId);
console.log(JSON.stringify(await creator.get(result.operationId)));
