import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = '.runtime/fu4';
const read = name => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
const fill = read('backfill-result'), cycles = read('cycle-repair');
const audit = read('reorganization-audit'), bench = read('benchmark-writes');
const escape = value => String(value ?? '—').replace(/[&<>"']/g, key =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[key]);
const table = (header, rows) => `<table><thead><tr>${header.map(x => `<th>${escape(x)}</th>`).join('')}</tr></thead>
  <tbody>${rows.map(row => `<tr>${row.map(x => `<td>${escape(x)}</td>`).join('')}</tr>`).join('\n')}</tbody></table>`;
const totals = (rows, key) => rows.reduce((n, row) => n + row[key], 0);
const cards = [
  ['42 张孤儿卡', fill.orphans], ['22 张收件已完成的卡', fill.inbox], ['40 张引用已找不到的卡', fill.missingInbox],
].map(([title, rows]) => `<details${rows === fill.orphans ? ' open' : ''}><summary>${title}</summary>${
  table(['卡片 ID', '类型', '去向', '原上级', '新上级', '分类'],
    rows.map(x => [x.id, x.type, x.result, x.parentBefore, x.parentAfter, x.reason]))}</details>`).join('\n');
const evidence = audit.evidence, duplicate = evidence.repeatedDirtySuccessWithoutNewMerge;
const docs = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Session Graph FU4 验收明细</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;max-width:1180px;margin:32px auto;padding:0 16px;color:#202624}
a{color:#136b55} table{border-collapse:collapse;width:100%;margin:12px 0 24px;table-layout:auto}
td,th{padding:6px 10px;border-bottom:1px solid #d7e0dc;text-align:left;overflow-wrap:anywhere;}
thead{background:#edf5f1} h1{font-size:27px} h2{font-size:20px;margin-top:32px}
details{margin-bottom:12px} summary{cursor:pointer} code{overflow-wrap:anywhere}
</style>
<h1>Session Graph FU4 验收明细</h1>
<p><a href="#backfill">回填去向</a> · <a href="#reorganization">重整调用</a> · <a href="#performance">耗时</a></p>
<h2 id="backfill">回填去向</h2>
<p>原始孤儿 42 → 0；引用已完成收件的可见卡 22 → 3。42 张孤儿全部验收；22 张中 19 张验收，3 张有其他会话引用而保留。
另有 40 张引用的收件条目已找不到，其中 38 张由于上级验收一起完成，2 张保留。各类可能重叠，按卡片 ID 核对。</p>
<p>主回填组 <code>${escape(fill.groupId)}</code>；拆环组 <code>${escape(cycles.groupId)}</code>。快照：<code>${escape(fill.snapshot.path)}</code>。
迁移遗留的两个父子环拆开后，37 张卡恢复显示；拆掉的是自动关系。</p>
${cards}
${table(['拆环卡片', '原上级', '新上级'], cycles.moves.map(x => [x.id, x.parentBefore, x.parentAfter]))}
<h2 id="reorganization">重整调用：2026-11-20，UTC</h2>
<p>截至 ${escape(audit.cutoff)}。已知日常重整 ${totals(audit.hours, 'dirty')} 次、全量 ${totals(audit.hours, 'all')} 次、
补跑 ${totals(audit.hours, 'retry')} 次、旧日志无法确认 ${totals(audit.hours, 'unknown')} 次。
单次有记账的输入中位数 ${evidence.medianInput.toLocaleString()}，峰值 ${evidence.maxInput.toLocaleString()} token。</p>
${table(['UTC 小时', '日常', '全量', '补跑', '未知', '成功', '失败', '越界', '输入 token'],
  audit.hours.map(x => [String(x.hour).padStart(2, '0') + ':00', x.dirty, x.all, x.retry, x.unknown, x.ok, x.fail, x.outOfScope, x.input]))}
<details><summary>每轮候选数和实际调用</summary>${table(['开始（UTC）', '来源', '场上脏任务数', '本轮候选', '任务调用', '全局排序', '成功处理'],
  audit.rounds.map(x => [x.start, ({ dirty: '日常', all: '全量', retry: '补跑', unknown: '未知' })[x.trigger],
    x.dirtyAtStart, x.selected, x.totalTasksCalled, x.globalOrderCalls, x.processed]))}</details>
<p>依据：从 SQLite 调用收据找到轮次；旧日志没有触发标记，靠补跑队列缩减、全局排序和每日完成记录归类。中断轮次无法归类的保留为未知。</p>
<p>更新了 ${evidence.stampedMerges} 次有时间戳的合并记录；${evidence.unchangedQuickChecks} 次快速整理没有可处理批次。
全局水位写入 ${evidence.watermarkWrites} 次。确认 ${duplicate.calls} 次成功调用重复使用同一个合并时间，累计 ${duplicate.input.toLocaleString()} 输入 token；
另有 ${evidence.repeatedOutOfScopeByTask} 次可按任务识别的重复越界失败。重复成功的数字是历史可省的估算，不能当作上线后的节省量。</p>
<p>建议先观察新日志一个完整周期；保留现在的触发时间。如果之后要降全量输入，可考虑只全量复核发生变化的任务、
保留一次全局排序。这天一轮是 141 个任务请求加 1 次排序，预计每少跑一个请求省约 ${evidence.medianInput.toLocaleString()} 输入 token（按当天单次中位数估算）。</p>
<h2 id="performance">耗时（毫秒）</h2>
${table(['节点', '验收分支大小', '验收中位数 / 最慢', '手机事件中位数 / 最慢', '/graph-ui 中位数 / 最慢', '/graph-ui 首读'],
  bench.benchmark.map(x => [x.nodes, x.acceptanceBranch, `${x.accept.p50} / ${x.accept.max}`,
    `${x.inbox.p50} / ${x.inbox.max}`, `${x.graph.p50} / ${x.graph.max}`, x.coldGraphMs]))}
<p>验收包含事务和热视图维护；压测使用隔离内存库，手机场景分支 8 张。图读取包含 JSON 序列化。</p>
</html>`;
writeFileSync(join(dir, 'verification.html'), docs, { mode: 0o600 });
