import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { VisibleTree } from '../visible-tree.mjs';
import { buildGraphContext, personalGraphSources } from '../graph-reorganization.mjs';

const [command, source, arg, output] = process.argv.slice(2);
const db = command === 'report' ? null : new DatabaseSync(source, { readOnly: true });
const get = id => {
  const row = db.prepare('SELECT data FROM meta WHERE id=? AND deleted=0').get(id);
  return row && JSON.parse(row.data);
};
const title = data => data?.user?.title || data?.auto?.title || data?.title || '';
const cents = value => Math.round(value * 100) / 100;
function bench() {
  const base = new VisibleTree(db).nodes;
  const priority = get('graph:priority')?.value ?? {};
  const materials = { personal: personalGraphSources()(), brief: get('brief:global')?.text ?? '' };
  for (const size of [3700, 37000]) {
    const rows = new Map();
    for (let copy = 0; rows.size < size; copy++) {
      for (const [id, row] of base) {
        const key = copy ? `${copy}:${id}` : id;
        const parent = row.data.parentId;
        rows.set(key, { ...row, id: key, data: { ...row.data, id: key,
          parentId: copy && parent ? `${copy}:${parent}` : parent } });
        if (rows.size === size) break;
      }
    }
    const pending = [...rows].flatMap(([id, row]) => row.data.type === 'Task' ? [{ id, rev: 1 }] : []);
    const samples = [];
    let context;
    for (let i = 0; i < 8; i++) {
      const start = performance.now();
      context = buildGraphContext(rows, pending, { priority, materials, mode: 'graph_full' });
      samples.push(performance.now() - start);
    }
    const measured = samples.sort((a, b) => a - b);
    console.log(JSON.stringify({ size, medianMs: cents((measured[3] + measured[4]) / 2), maxMs: cents(measured.at(-1)),
      selected: context.selected.length, pending: pending.length, skeleton: context.input.skeleton.length,
      inputBytes: context.estimatedInput }));
  }
}

function audit() {
  const begin = Date.parse(arg);
  const log = readFileSync('.port-dashboard-logs/sg-core.log', 'utf8').split(/\r?\n/u).flatMap(line => {
    try {
      const row = JSON.parse(line);
      return Date.parse(row.at) >= begin ? [row] : [];
    } catch { return []; }
  });
  const calls = log.filter(row => row.event === 'ai-usage' && ['reorganization','brief'].includes(row.purpose));
  const rounds = log.filter(row => row.event === 'reorganization-round-finish');
  const first = rounds.find(row => row.processed);
  const priority = get('graph:priority')?.value ?? {};
  const queue = db.prepare('SELECT count(*) AS n FROM reorg_pending').get().n;
  const roll = get('reorg:rolling-window')?.attempts ?? [];
  const attempts = calls.map(row => ({ at: new Date(Date.parse(row.at) - (row.duration ?? 0)).toISOString(),
    outcome: row.outcome, workflow: row.workflow, input: row.input ?? null, bytes: row.inputBytes ?? null, status: row.status ?? null }));
  const observedAt = Date.now();
  const windows = [];
  for (let at = begin; at < observedAt; at += 3_600_000) {
    const end = Math.min(at + 3_600_000, observedAt);
    windows.push({ start: new Date(at).toISOString(), end: new Date(end).toISOString(),
      calls: attempts.filter(row => +new Date(row.at) >= at && +new Date(row.at) < end).length });
  }
  const instants = attempts.map(row => Date.parse(row.at)).sort((a, b) => a - b);
  let oldest = 0, peak = 0;
  for (const [index, at] of instants.entries()) {
    while (instants[oldest] <= at - 3_600_000) oldest++;
    peak = Math.max(peak, index - oldest + 1);
  }
  const report = { begin: new Date(begin).toISOString(), observedAt: new Date().toISOString(),
    minutes: cents((Date.now() - begin) / 60_000), attempts, rolling: roll.map(at => new Date(at).toISOString()),
    pending: queue, quota: !!get('reorg:quota-stop'), rounds, windows, peak };
  const roots = new Map(db.prepare(`SELECT id,data FROM nodes WHERE deleted=0 AND visible=1
    AND status IN ('unfinished','waiting') AND parent IS NULL AND json_extract(data,'$.type')='Project'`)
    .all().map(row => [row.id, title(JSON.parse(row.data))]));
  const list = map => [...map.values()].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  if (first) {
    const rows = db.prepare("SELECT id,entity,before_json,after_json FROM changes WHERE group_id=? ORDER BY seq").all(first.groupId);
    const beforeRoots = new Map(roots), afterRoots = new Map(roots);
    const changes = [];
    let moved = [];
    const root = d => d?.type === 'Project' && !d.parentId && d.visible !== false && d.status !== 'completed';
    for (const row of rows) {
      const a = JSON.parse(row.before_json)?.data, b = JSON.parse(row.after_json)?.data;
      if (row.entity === 'nodes') {
        for (const [map, d] of [[beforeRoots, a],[afterRoots, b]]) {
          if (root(d)) map.set(row.id, title(d));
          else map.delete(row.id);
        }
        if (a && b && title(a) !== title(b)) changes.push({ id: row.id, before: title(a), after: title(b),
          tier: b.user?.priority ?? priority.items?.[row.id]?.importanceTier ?? null });
      } else if (row.id === 'graph:priority') {
        const previous = new Set(a?.value?.changes?.map(item => item.id) ?? []);
        moved = (b?.value?.changes ?? []).filter(item => item.kind === 'move' && !previous.has(item.id));
      }
    }
    const rank = new Map((priority.orderedTaskIds ?? []).map((id, i) => [id, i]));
    changes.sort((a, b) => +(b.tier === 'high') - +(a.tier === 'high') || (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
    report.first = { ...first, renamed: changes.length, titles: changes.slice(0, 20),
      projectsBefore: list(beforeRoots), projectsAfter: list(afterRoots), moves: moved };
  } else report.projectsBefore = list(roots);
  console.log(JSON.stringify({ ...report, first: first ? { ...first, renamed: report.first.renamed } : null, projectsBefore: undefined }));
  if (output) writeFileSync(output, JSON.stringify(report, null, 2));
}

function report() {
  const data = JSON.parse(readFileSync(source, 'utf8'));
  const input = JSON.parse(readFileSync(arg, 'utf8'));
  const first = data.first;
  const observed = input.observation ? JSON.parse(readFileSync(input.observation, 'utf8')) : null;
  const escape = value => String(value ?? '—').replace(/[&<>"']/gu, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
  function table(head, rows) {
    const cells = (values, tag) => values.map(x => `<${tag}>${escape(x)}</${tag}>`).join('');
    return `<table><thead><tr>${cells(head, 'th')}</tr></thead><tbody>${
      rows.map(row => `<tr>${cells(row, 'td')}</tr>`).join('\n')}</tbody></table>`;
  }
  const list = values => `<ul>${values.map(value => `<li>${escape(value)}</li>`).join('')}</ul>`;
  const callTable = audit => audit.attempts.length
    ? table(['开始时间 UTC', '用途', '结果', '输入 token'], audit.attempts.map(call => [
      call.at, call.workflow, call.outcome, call.input,
    ]))
    : '<p>窗口内没有已完成的模型请求。</p>';
  const windowTable = audit => table(['UTC 窗口起点', '窗口终点', '请求数'],
    audit.windows.map(window => [window.start, window.end, window.calls]));
  const html = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SG Core · FU5 验收</title>
<style>body{font:16px/1.6 system-ui,sans-serif;color:#152125;background:#fff;margin:2rem auto;padding:0 1.2rem;max-width:70rem}
h1,h2{line-height:1.25}table{width:100%;border-collapse:collapse;margin:1rem 0}td,th{padding:.5rem .75rem;text-align:left;vertical-align:top;border-bottom:1px solid #d7e0e2}
th{background:#e6f1ed}code{overflow-wrap:anywhere}summary{cursor:pointer;font-weight:600}small{color:#405357}</style>
<h1>第二期补充 5 · 生产验收</h1>
<p>${escape(input.status)}。核心回归 ${escape(input.tests)} 项，实际服务进程 ${escape(input.pid)}。</p>
<h2>模型请求</h2>
<p>任务书中的 FU4 对照：每小时约 40–60 次，每次约 90,000 输入 token。FU5 的日常重整、全量、重试和简报共用同一个 Sol 预算。</p>
<h3>生产实跑</h3>
${callTable(data)}
${observed ? `<h3>最终进程的生产观察</h3>
<p>开始 ${escape(observed.begin)}；采集于 ${escape(observed.observedAt)}；共 ${escape(observed.minutes)} 分钟。</p>
${callTable(observed)}
${windowTable(observed)}
<p>窗口内滚动额度记录：${escape(observed.rolling.filter(at => Date.parse(at) >= Date.parse(observed.begin)).length)} 次；日志所见滑动 60 分钟峰值：${escape(observed.peak)} 次。采集时还有 ${escape(observed.pending)} 条待处理变化；额度暂停：${observed.quota ? '是' : '否'}。</p>` : ''}
<h2>资源预算</h2>
${table(['节点数','构建中位数 (ms)','最慢 (ms)','本次送入的骨架数'], input.bench.map(row => [row.size, row.medianMs, row.maxMs, row.skeleton]))}
${table(['进程 PID','采样秒数','单核 CPU (%)','期间无系统输入'], input.cpu.map(row => [
    row.pid, +row.elapsed.toFixed(2), +row.oneCorePercent.toFixed(2), row.unchangedInput ? '是' : '否',
  ]))}
${first ? `<h2>首轮实际写入</h2>
<p>处理 ${escape(first.processed)} 个变化，写了 ${escape(first.applied)} 张卡；改写 ${escape(first.renamed)} 个标题，生成 ${escape(first.moves.length)} 条高优先级通知。撤销分组：<code>${escape(first.groupId)}</code>。</p>
${table(['原名','新名','档位'], first.titles.map(row => [row.before, row.after, row.tier]))}
<details><summary>顶层项目 · 合并前 (${first.projectsBefore.length})</summary>${list(first.projectsBefore)}</details>
<details><summary>顶层项目 · 合并后 (${first.projectsAfter.length})</summary>${list(first.projectsAfter)}</details>
<h2>移动通知</h2>
${table(['卡片','来源父级','目标父级','自身分档','原因'], first.moves.map(row => [
    row.title, row.fromParent.title, row.toParent.title, `${row.fromTier ?? '无'} → ${row.toTier ?? '无'}`, row.reason,
  ]))}
<h3>实跑批次和撤销分组</h3>
${table(['分组 ID', '处理变化', '写入卡片', '高优先级变更', '输入 token'], data.rounds.map(row => [
    row.groupId, row.processed, row.applied, row.moves, row.input,
  ]))}` : ''}
${input.checks?.length ? `<h2>运行检查</h2>${list(input.checks)}` : ''}
</html>`;
  writeFileSync(output, html);
}
try {
  if (command === 'bench') bench();
  else if (command === 'audit') audit();
  else if (command === 'report') report();
  else throw Error('Expected bench, audit or report');
} finally { db?.close(); }
