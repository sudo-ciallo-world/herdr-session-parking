import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';
import { dryRun, pipePath } from './restart-recovery.mjs';

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url));
const { herdr_env } = JSON.parse(fs.readFileSync(new URL('./runtime/service.json', import.meta.url), 'utf8'));
const socket = herdr_env.HERDR_SOCKET_PATH;
console.log(JSON.stringify(await dryRun(new HerdrPipe({ pipePath: pipePath(socket) }), socket, runtime)));
