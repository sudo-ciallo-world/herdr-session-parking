import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url));
const read = file => JSON.parse(readFileSync(path.join(runtime, file), 'utf8'));
const rows = [
  ['claude', 'direct', 'b2f859a6', 'claude'],
  ['claude', 'resume', '7a2acc09', 'claude --resume <id>'],
  ['claude', 'continue', 'b2f859a6', 'claude -c'],
  ['claude', 'flags', '7a2acc09', '--model / --permission-mode / --dangerously-skip-permissions'],
  ['claude', 'herdr', 'b2f859a6', 'herdr agent start'],
  ['claude', 'phone', '7a2acc09', 'phone panel SessionCreator'],
  ['claude', 'empty', '7a2acc09', 'empty'],
  ['codex', 'direct', '5ca0a8a8', 'codex'],
  ['codex', 'resume', '67f0317d', 'codex resume <id>'],
  ['codex', 'flags', 'c0f5a017', '-m / -c model_reasoning_effort'],
  ['codex', 'herdr', 'c0f5a017', 'herdr agent start'],
  ['codex', 'restart', '67f0317d', 'restart-codex runtime'],
  ['codex', 'phone', 'c0f5a017', 'phone panel SessionCreator'],
  ['codex', 'empty', '170dad69', 'empty'],
  ['agy', 'direct', '41badcbd', 'agy'],
  ['agy', 'resume', '41badcbd', 'agy --conversation <id>'],
  ['agy', 'herdr', '81f751ff', 'herdr agent start --model --mode --add-dir'],
  ['agy', 'switch', '12eeab43', 'agy followed by /model'],
  ['agy', 'empty', '41badcbd', 'empty'],
  ['omp', 'direct', 'dcbdefb7', 'omp'],
  ['omp', 'resume', 'dcbdefb7', 'omp --resume'],
  ['omp', 'herdr', '3cd7c816', 'herdr agent start'],
  ['omp', 'empty', 'dcbdefb7', 'empty'],
  ['claude', 'working', '430b4265', 'live model turn'],
  ['codex', 'draft', '170dad69', 'unsent draft'],
  ['claude', 'child', '430b4265', 'linked child with test status and running process'],
  ['claude', 'background', '430b4265', 'real short-lived process with isolated task marker'],
];

const details = {
  environment: 'Independent Herdr server and named pipe for every run; tabs used no-focus and were moved using tab.move, the server operation underlying a drag. No physical mouse or phone interaction.',
  limits: [
    'Tested the enumerated routes and their concrete options. Arbitrary CLI aliases, plugins, and other options were not exercised.',
    'Cadence: Herdr events plus the existing deferred backoff; the checks wait for the reason to clear before closing the tab.',
    'Codex resumed settings were confirmed against the original saved effective state and the actual resumed native command line. No additional model turn was sent after wake.',
    'The OMP CLI did not expose a separately verifiable permission mode for these tests. Tested model and effort and checked the same conversation history.',
    'Empty Claude and Codex runs verified exact replay of native argv, including permission flags where present; they did not independently read resolved model, effort and permissions.',
    'Phone cases used the real panel SessionCreator against an isolated Herdr, without touching the physical phone or production panel.',
    'Child and background cases verify the guard and release with a real short-lived process and explicit test markers; they do not exhaust every way a harness spawns work.',
    'Codex restart used the actual restart runtime against the existing CLI; the global installer was not run.',
  ],
  historical: [
    { pane: 'w8:pZV', terminal: 'term_66112d064332e4b', at_utc: '2026-11-25T20:49:16.884Z',
      kind: 'agy', launch: 'phone', source: 'watcher.log.3:422 and ../herdr-phone-panel/runtime/created-sessions.json',
      reason: null, outcome: 'No matching deferred or parked evidence was found for this crossing.' },
    { pane: 'w8:p0F', terminal: 'term_66121d74544ec5f', at_utc: '2026-11-25T23:22:25.823Z',
      kind: 'agy', launch: 'manual test', source: 'watcher.log.3:2025 and agy-parking-proof-20261126/restart-registry.json',
      reason: null, parked_at_utc: '2026-11-25T23:25:28.340267Z', resumed_at_utc: '2026-11-25T23:25:28.880242Z',
      later_evidence: 'agy-parking-proof-20261126/parked/cb23a578-6cfa-4aee-8e28-1ea8151b9b69.json' },
  ],
  code_changes: [
    'Record a reason on waiting, refusal and cancellation; show state labels and clear them after wake or cancellation.',
    'Safely replay blank launches and defer instead of dropping an unproven conversation.',
    'Accept an idle Codex resume without a lifecycle hook only with matching argv, footer, database and last completed work.',
    'Retain agy settings and extra directories, read effective runtime options, and replay Neon tiers using the supported model ID.',
    'Recognize OMP broker unit inventory and refuse live unowned background work.',
  ],
  test_counts: { node: 86, python: 68 },
};

const cases = rows.map(([agent, scenario, run, route]) => {
  const folder = `park-matrix-${run}`;
  const stem = `${agent}-${scenario}`;
  const evidence = `${folder}/${stem}.json`;
  const sample = read(evidence);
  const isCodex = agent === 'codex';
  const confirmation = sample.effective_verified ? 'runtime' : sample.effective_launch_verified ? 'native_argv' : 'original_argv_replay';
  const before = sample.initial?.process_info?.foreground_processes?.[0]?.argv;
  const after = sample.after?.process_info?.foreground_processes?.[0]?.argv;
  const sameArgv = before && after ? JSON.stringify(before) === JSON.stringify(after) : null;
  const attempts = readdirSync(runtime).filter(n => /^park-matrix-[a-f0-9]{8}$/.test(n)).flatMap(n => {
    const filename = `${n}/${stem}.json`;
    try {
      const r = read(filename);
      return r.passed === false ? [{ evidence: filename, error: r.error, park_seconds: r.park_seconds }] : [];
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  });
  if (!sample.passed || !sample.closed || !sample.park_seconds) throw new Error(`Incomplete check: ${evidence}`);
  return {
    agent, scenario, route, passed: true, park_seconds: sample.park_seconds, evidence,
    watcher_log: `${folder}/watcher.log`, test_pane_closed: sample.closed,
    sidebar_hold: sample.hold_label ?? null,
    same_session: sample.fresh ? 'no_prior_history' : true,
    effective_settings: sample.effective,
    model_and_effort: confirmation,
    permissions: sample.effective?.permission_mode || sample.effective?.mode ? 'runtime'
      : agent === 'omp' ? 'not_separately_observed'
      : isCodex && sample.effective_launch_verified ? 'native_argv' : 'original_argv_replay',
    exact_original_argv_match: sameArgv, earlier_failed_attempts: attempts,
  };
});
const service_evidence = 'park-matrix-service-20261126.json';
const service = read(service_evidence);
const report = { created_at: new Date().toISOString(), ...details, cases, service_evidence, service,
  passed: cases.every(c => c.passed) && service.passed };
writeFileSync(path.join(runtime, 'park-matrix-20261126.json'), JSON.stringify(report, null, 2) + '\n');
console.log(`${cases.length} cases, production check: ${service.passed}, idle CPU: ${service.cpu?.single_core_percent}% of one core`);
