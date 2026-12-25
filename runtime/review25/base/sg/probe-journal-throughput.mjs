import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const target = join(mkdtempSync('E:/sg-core-journal-rehearsal-'), 'test.jsonl');
const script = `
$ErrorActionPreference = 'Stop'
$file = [IO.FileStream]::new($env:SG_PROBE_TARGET, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read, 1, [IO.FileOptions]::WriteThrough)
try {
  [Console]::Out.WriteLine('ready')
  while (($line = [Console]::In.ReadLine()) -ne $null) {
    $bytes = [Convert]::FromBase64String($line)
    $file.Write($bytes, 0, $bytes.Length)
    [Console]::Out.WriteLine('ok')
  }
} finally { $file.Dispose() }
`;
const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
  { windowsHide: true, env: { ...process.env, SG_PROBE_TARGET: target }, stdio: ['pipe', 'pipe', 'inherit'] });
const exited = once(child, 'exit');
const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const store = new Store(join(mkdtempSync(join(root, '.runtime-rehearsal-')), 'throughput.sqlite3'));
const dbTimes = [], journalTimes = [], totalTimes = [];
try {
  if ((await reader.next()).value !== 'ready') throw Error('WriteThrough worker did not start');
  for (let i = 0; i < 110; i++) {
    const t = performance.now();
    store.apply([{ entity: 'nodes', id: 'probe', expectedVersion: i, data: { title: 'TEST-ONLY', counter: i } }],
      { receipt: { id: `probe:${i}`, hash: 'probe' } });
    const a = performance.now();
    const row = store.changes(i, 1).rows[0];
    child.stdin.write(Buffer.from(JSON.stringify({ ...row, end: true }) + '\n').toString('base64') + '\n');
    if ((await reader.next()).value !== 'ok') throw Error('WriteThrough worker failed');
    const b = performance.now();
    if (i >= 10) { dbTimes.push(a - t); journalTimes.push(b - a); totalTimes.push(b - t); }
  }
  const summarize = times => {
    times.sort((a, b) => a - b);
    return [.5, .95, 1].map(q => +times[Math.ceil(q * times.length) - 1].toFixed(2));
  };
  console.log(JSON.stringify({ percentiles: ['p50', 'p95', 'max'], sqlite: summarize(dbTimes),
    writeThroughAndIPC: summarize(journalTimes), total: summarize(totalTimes) }));
} finally {
  child.stdin.end();
  await exited;
  store.close();
}
