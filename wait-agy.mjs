import { spawnSync } from 'node:child_process';
import { AgyState, agySession } from './agy-state.mjs';

const [paneId, base, max = '14400'] = process.argv.slice(2);
const reader = new AgyState();
const started = Date.now();
function getPane() {
  const cmd = spawnSync('herdr', ['pane', 'get', paneId], { windowsHide: true, encoding: 'utf8', timeout: 4000 });
  if (cmd.error) return;
  try {
    const response = JSON.parse(cmd.stdout);
    if (response.error?.code === 'pane_not_found') return null;
    return response.result?.pane;
  } catch { return undefined; }
}

for (;;) {
  const pane = getPane();
  if (pane && pane.agent !== 'agy') process.exit(5); // delegate to the existing Codex behavior
  if (pane === null) process.exit(base === '--seq' ? 5 : 4);
  const session = pane && agySession(pane);
  const row = reader.observe(session ? [session] : []).get(session);
  const seq = (row?.idx ?? -1) + 1;
  if (base === '--seq' && pane && (!session || row)) {
    console.log(seq);
    process.exit(0);
  }
  if (base !== '--seq' && pane?.agent_status === 'blocked') {
    console.log(`pane ${paneId} blocked`);
    process.exit(2);
  }
  if (base !== '--seq' && row?.state === 'idle' && seq > Number(base)) {
    console.log(`pane ${paneId} done seq=${seq}`);
    process.exit(0);
  }
  if (Date.now() - started >= (base === '--seq' ? 6000 : Number(max) * 1000)) {
    console.error(`pane ${paneId} timeout status=${row?.state || pane?.agent_status || 'unknown'}`);
    process.exit(3);
  }
  await new Promise(resolve => setTimeout(resolve, 2500));
}
