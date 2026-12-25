import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const start = Date.parse('2026-11-20T00:00:00Z'), end = start + 86_400_000;
const cutoff = process.argv[2] ? Date.parse(process.argv[2]) : Date.now();
const output = '.runtime/fu4';
const db = new DatabaseSync('.runtime/sg.sqlite3', { readOnly: true });
const events = readFileSync('.port-dashboard-logs/sg-core.log', 'utf8').split(/\r?\n/).flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; }
});
let pending;
const history = [], retry = [], daily = [], watermarks = [];
const after = row => JSON.parse(row.after_json)?.data;
for (const row of db.prepare(`SELECT seq,at,id,before_json,after_json FROM changes WHERE id IN
  ('graph:reorganization','round:last','ai:followup7-retry','ai:daily','ai:last-reorg') ORDER BY seq`).iterate()) {
  const data = after(row);
  if (row.id === 'graph:reorganization' && data?.value?.status === 'analyzing') {
    if (pending && !pending.endSeq) pending.endSeq = row.seq - 1;
    pending = { groupId: data.value.groupId, startSeq: row.seq, start: row.at, calls: [], knownTrigger: data.value.trigger,
      knownSelected: data.value.selected };
    history.push(pending);
  } else if (row.id === 'round:last' && pending?.groupId === data?.groupId) {
    Object.assign(pending, { endSeq: row.seq, end: row.at, processed: data.processed });
  } else if (row.id === 'ai:followup7-retry') {
    const before = JSON.parse(row.before_json)?.data?.taskIds ?? [];
    if (before.length > (data?.taskIds?.length ?? 0)) retry.push(row.seq);
  } else if (row.id === 'ai:daily') daily.push(row.seq);
  else if (row.id === 'ai:last-reorg' && data) watermarks.push(row.at);
}
const stamp = db.prepare('SELECT seq FROM receipts WHERE id=?');
const failureTask = db.prepare(`SELECT id FROM changes WHERE seq=? AND entity='meta' AND id>=? AND id<?`);
const current = db.prepare('SELECT seq FROM clock').get().seq;
for (const round of history) {
  if (!round.endSeq) round.endSeq = current;
}
let lastQuick;
for (const line of events) {
  if (line.event === 'task-quick-finished' && line.reason === 'before-reorganization') lastQuick = line;
  if (line.event !== 'ai-usage' || line.purpose !== 'reorganization') continue;
  if (Date.parse(line.at) >= cutoff) continue;
  const seq = stamp.get(`usage:${line.callId}`)?.seq;
  const round = history.find(item => seq > item.startSeq && seq <= item.endSeq);
  const inferred = line.workflow === 'reorganization' && lastQuick && (!round || Date.parse(lastQuick.at) >= round.start)
    ? lastQuick.taskId : undefined;
  const exact = failureTask.get((seq ?? 0) + 1, `rest:${line.model}:`, `rest:${line.model};`)?.id.slice(line.model.length + 6);
  const row = { at: Date.parse(line.at), input: line.input ?? 0, output: line.output ?? 0, cache: line.cache ?? 0,
    ok: line.ok, code: line.code, global: line.workflow === 'global_order', task: line.taskId ?? exact ?? inferred };
  if (line.workflow === 'reorganization') lastQuick = undefined;
  (round?.calls ?? (history.unknown ??= [])).push(row);
}
const mergeChanges = db.prepare(`SELECT id,at,after_json FROM changes WHERE entity='meta' AND id>='merged:' AND id<'merged;' ORDER BY seq`).all();
const mergeTimes = new Map();
for (const change of mergeChanges) {
  const id = change.id.slice(7), at = after(change)?.at ?? 0;
  if (!mergeTimes.has(id)) mergeTimes.set(id, []);
  mergeTimes.get(id).push([change.at, at]);
}
const statusAt = db.prepare(`SELECT after_json FROM changes WHERE entity='nodes' AND id=? AND seq<? ORDER BY seq DESC LIMIT 1`);
function dirtyCount(round) {
  const latest = new Map();
  const prior = watermarks.filter(at => at < round.start).at(-1) ?? 0;
  for (const change of mergeChanges) {
    if (change.at > round.start) break;
    const mergedAt = after(change)?.at ?? 0;
    latest.set(change.id.slice(7), mergedAt);
  }
  return [...latest].filter(([id, at]) => {
    if (at <= prior || at > round.start) return false;
    const node = after(statusAt.get(id, round.startSeq) ?? { after_json: null });
    return node && node.visible !== false;
  }).length;
}
const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, dirty: 0, all: 0, retry: 0, unknown: 0,
  ok: 0, fail: 0, outOfScope: 0, input: 0, cache: 0, output: 0, roundsStarted: 0, dirtySelected: 0 }));
const tagged = [...history.map(round => {
  const trigger = round.knownTrigger ?? (retry.some(seq => seq > round.startSeq && seq < round.endSeq) ? 'retry' :
    round.calls.some(row => row.global) || (round.end && daily.some(seq => seq > round.endSeq && seq <= round.endSeq + 5)) ? 'all' :
    round.end ? 'dirty' : 'unknown');
  const startHour = round.start < cutoff && hours[Math.floor((round.start - start) / 3_600_000)];
  const dirty = startHour && dirtyCount(round);
  if (startHour) { startHour.roundsStarted++; startHour.dirtySelected += dirty; }
  return { ...round, trigger, dirty };
}), { trigger: 'unknown', calls: history.unknown ?? [] }];
for (const { trigger, calls } of tagged) for (const row of calls) {
  const hour = hours[Math.floor((row.at - start) / 3_600_000)];
  if (!hour) continue;
  hour[trigger]++;
  if (row.ok) hour.ok++; else hour.fail++;
  hour.outOfScope += +(row.code === 'REORGANIZATION_OUT_OF_SCOPE');
  for (const name of ['input','cache','output']) hour[name] += row[name];
}
const inDay = tagged.flatMap(round => round.calls.filter(row => row.at >= start && row.at < end).map(row => ({ ...row, trigger: round.trigger })));
const occurrences = new Map(), successful = new Map();
const noNew = { calls: 0, input: 0 };
let repeatedFailures = 0, repeatedSuccess = 0, repeatedSuccessInput = 0;
for (const call of inDay) {
  if (!call.task) continue;
  if (call.code === 'REORGANIZATION_OUT_OF_SCOPE') {
    if (occurrences.has(call.task)) repeatedFailures++;
    occurrences.set(call.task, true);
  }
  if (call.ok && call.trigger === 'dirty') {
    if (successful.has(call.task)) { repeatedSuccess++; repeatedSuccessInput += call.input; }
    const recorded = (mergeTimes.get(call.task) ?? []).filter(([at]) => at <= call.at).at(-1)?.[1] ?? 0;
    if (successful.get(call.task) === recorded) { noNew.calls++; noNew.input += call.input; }
    successful.set(call.task, recorded);
  }
}
const merges = mergeChanges.filter(row => row.at >= start && row.at < Math.min(end, cutoff));
const quickSettled = events.filter(row => row.event === 'task-quick-finished' && Date.parse(row.at) >= start && Date.parse(row.at) < Math.min(end, cutoff));
const inputs = inDay.map(call => call.input).filter(input => input > 0).sort((a, b) => a - b);
const detail = {
  cutoff: new Date(cutoff).toISOString(),
  hours: hours.filter(x => x.ok || x.fail || x.roundsStarted),
  rounds: tagged.filter(round => round.start >= start && round.start < Math.min(end, cutoff)).map(round => ({
    start: new Date(round.start).toISOString(), trigger: round.trigger, dirtyAtStart: round.dirty,
    selected: round.knownSelected ?? (round.trigger === 'dirty' ? round.dirty : null),
    totalTasksCalled: round.calls.filter(row => !row.global).length,
    globalOrderCalls: round.calls.filter(row => row.global).length, processed: round.processed ?? null,
  })),
  evidence: { mergedWrites: merges.length, stampedMerges: merges.filter(row => after(row)?.at).length,
    unchangedQuickChecks: quickSettled.filter(row => row.batches === 0).length,
    watermarkWrites: watermarks.filter(at => at >= start && at < Math.min(end, cutoff)).length,
    identifiedCalls: inDay.filter(call => call.task).length,
    repeatedOutOfScopeByTask: repeatedFailures, repeatedDirtySuccessByTask: repeatedSuccess, repeatedDirtySuccessInput: repeatedSuccessInput,
    repeatedDirtySuccessWithoutNewMerge: noNew, medianInput: inputs[Math.floor(inputs.length / 2)],
    maxInput: inputs.at(-1) },
  attribution: 'UTC; usage receipt sequence joins the round interval. Retry is a shrinking persisted queue; all needs global ordering or a daily completion marker. Unfinished legacy rounds without either marker are unknown. Dirty count is reconstructed from then-visible merged records and the previous global watermark. Repeated successes are an upper bound on savings because content may have changed between calls.',
};
db.close();
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'reorganization-audit.json'), JSON.stringify(detail, null, 2));
console.log(JSON.stringify(detail));
