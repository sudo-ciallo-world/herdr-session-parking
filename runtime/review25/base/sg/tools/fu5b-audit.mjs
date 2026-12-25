import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../store.mjs';
import { isArchitectureRoot } from '../graph-reorganization.mjs';

const [snapshotPath, groupId, out, pid, tests, graphUi] = process.argv.slice(2);
const live = new DatabaseSync('.runtime/sg.sqlite3', { readOnly: true });
const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
const fromRow = (row, field) => JSON.parse(row[field])?.data;
const title = d => d?.user?.title || d?.auto?.title || d?.title || '';
const sortTitle = (a, b) => title(a).localeCompare(title(b), 'zh-CN');
const active = db => new Map(db.prepare(`SELECT id,version,data FROM nodes
  WHERE deleted=0 AND visible=1 AND status IN ('unfinished','waiting')`).all()
  .map(row => [row.id, { ...row, data: JSON.parse(row.data) }]));
const nodesOf = rows => new Map([...rows].map(([id, row]) => [id, row.data]));
const journal = id => live.prepare('SELECT * FROM changes WHERE group_id=? ORDER BY seq').all(id);
const before = nodesOf(active(snapshot)), after = nodesOf(active(live));
const rootsOf = rows => [...rows.values()].filter(isArchitectureRoot).sort(sortTitle);
const [beforeRoots, afterRoots] = [rootsOf(before), rootsOf(after)];
const round = journal(groupId);
const nodeEdits = round.filter(row => row.entity === 'nodes');
const oldGroup = JSON.parse(readFileSync('.runtime/fu5/production.json', 'utf8')).first.groupId;
const oldEdits = journal(oldGroup).filter(row => row.entity === 'nodes');

let undoCount = 0;
if (round.length) {
  const copy = new Store(':memory:');
  try {
    const afterBatch = active(live);
    for (const row of round) {
      const { version, data } = JSON.parse(row.after_json);
      if (row.entity === 'nodes' && data) afterBatch.set(row.id, { id: row.id, version, data });
      else if (row.entity === 'meta') copy.stmts.meta.insert.run(row.id, version, JSON.stringify(data), +!data);
      copy.addChange.run(row.seq, row.at, row.tx, row.group_id, row.entity, row.id, row.before_json, row.after_json);
    }
    for (const { id, version, data } of afterBatch.values()) {
      const stmt = copy.stmts.nodes;
      stmt.insert.run(id, version, JSON.stringify(data), 0, ...stmt.values(data));
    }
    const last = round.at(-1);
    copy.clockUpdate.run(last.seq, last.at);
    const undone = copy.undoGroup(groupId);
    assert.ok(undone?.results.length && undone.results.every(result => result.ok));
    for (const row of round) assert.deepEqual(copy.row(row.entity, row.id)?.data ?? null, fromRow(row, 'before_json') ?? null);
    assert.deepEqual(rootsOf(nodesOf(active(copy.db))).map(d => d.id).sort(), beforeRoots.map(d => d.id).sort());
    undoCount = undone.results.length;
  } finally { copy.close(); }
}

const findings = [
  ['手机端替代方案', '偏离主题', '原题要比较 Orca 或社区 Herdr 网页能否替代现有手机面板；新名只留下实体手机实测这一项。'],
  ['Router Project & Task Tracking System', '范围变窄', '保留了任务分流和表格跟踪，丢了自定义路由器的搭建、优化和提示词配置。'],
  ['KIT Masterarbeit 选题与申请', '大意保留', '摘要包含选题、导师和申请；新名保留选题与注册，省略校名。项目宜用名词短语。'],
  ['线上变现验证：', '范围变窄', '保留 14 天回款和采购线索两条线，但省略付费意愿及最低时薪验证；找单也还不是已接单。'],
  ['海外自由职业平台机制', '范围变窄', '原卡覆盖抽成、竞标成本和替代平台；新名只写费用及分包。'],
  ['云端自动化浏览器', '范围变窄', '云端浏览器和远程派单仍在，但省略任务托管与利用历史检索结果核验订单。'],
  ['不更换手机输入法', '范围变窄', '原题明确 iPhone、Windows、不换输入法和 Ditto 收录；新名只剩通用互传。'],
  ['Sub2API 与 CPA 代理网关配置', '大意保留', '保留本地模型网关与备用通道这一主旨，省略了辨认配置所需的网关专名。'],
  ['小红书任务方案与工具表现评测', '忠实', '保留平台、真实任务和对比工具的目标；节点是项目，标题形式宜为名词短语。'],
  ['Steam 账号安全与防盗号处置', '忠实', '与摘要的防钓鱼、盗号应急和凭证安全一致；节点是项目，标题形式宜为名词短语。'],
];
const names = findings.map(([match, verdict, why]) => {
  const row = oldEdits.find(row => title(fromRow(row, 'before_json')).includes(match));
  assert.ok(row, match);
  return [title(fromRow(row, 'before_json')), title(fromRow(row, 'after_json')), verdict, why];
});
const original = (pattern) => beforeRoots.filter(d => pattern.test(title(d)));
const blocks = [
  ['赚钱', /副业投资|两周回款|接单前查|eBay 商品|商业人物访谈/, 5],
  ['Dota', /Dota 2/, 2],
  ['域名邮件', /域名与邮件|域名解析与邮件/, 2],
].map(([label, filter, count]) => {
  const members = original(filter);
  const locations = members.map(d => after.get(d.id)?.parentId ?? null);
  const same = locations[0] && locations.every(id => id === locations[0]);
  const stacked = members.length === 2 && members.some(d => locations.includes(d.id));
  return [label, members.map(title).join('；'), locations.map(id => title(after.get(id)) || '顶层').join('；'),
    members.length === count && (same || (label !== '赚钱' && stacked)) ? '通过' : '未通过'];
});
const placeholders = original(/^新项目$/).map(d => [
  title(d), `父级已锁定：${d.user?.lockedFields?.parentId ? '是' : '否'}`,
  [...before.values()].filter(node => node.parentId === d.id).map(title).join('；') || '无活动子卡',
  after.get(d.id)?.parentId ? '已移动' : '保留在顶层',
]);
const groupedRoots = new Map();
for (const d of beforeRoots) {
  let node = after.get(d.id);
  for (const seen = new Set(); node?.parentId && !seen.has(node.id);) {
    seen.add(node.id); node = after.get(node.parentId);
  }
  if (!node || node.id === d.id) continue;
  if (!groupedRoots.has(node.id)) groupedRoots.set(node.id, []);
  groupedRoots.get(node.id).push([title(d), title(after.get(after.get(d.id)?.parentId))]);
}
const logs = readFileSync('.port-dashboard-logs/sg-core.log', 'utf8').split(/\r?\n/u).flatMap(text => {
  try { const row = JSON.parse(text); return row.groupId === groupId ? [row] : []; }
  catch { return []; }
});
const request = logs.find(row => row.event === 'ai-usage');
const finish = logs.find(row => row.event === 'reorganization-round-finish');
const removed = nodeEdits.filter(row => !fromRow(row, 'after_json')).length;
const renamed = nodeEdits.filter(row => fromRow(row, 'before_json') &&
  title(fromRow(row, 'before_json')) !== title(fromRow(row, 'after_json'))).length;
const esc = x => String(x ?? '—').replace(/[&<>"']/gu, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const table = (columns, rows) => `<table><thead><tr>${columns.map(x => `<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${
  rows.map(row => `<tr>${row.map(x => `<td>${esc(x)}</td>`).join('')}</tr>`).join('\n')}</tbody></table>`;
const listing = rows => `<ol>${rows.map(d => `<li>${esc(title(d))}</li>`).join('\n')}</ol>`;
const ok = afterRoots.length <= 15 && blocks.every(row => row[3] === '通过') && undoCount > 0 &&
  !removed && !renamed && request?.outcome === 'ok';
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>SG Core · FU5B 验收</title>
<style>body{font:16px/1.6 system-ui,sans-serif;color:#192625;background:#fff;max-width:77rem;margin:2rem auto;padding:0 1.2rem}h1,h2{line-height:1.3}th,td{padding:.4rem .6rem;text-align:left;vertical-align:top;border-bottom:1px solid #d2dedb}th{background:#e9f1ef}table{width:100%;border-collapse:collapse}details{margin:1rem 0}summary{cursor:pointer;font-weight:600}code{overflow-wrap:anywhere}</style>
<h1>FU5B · 顶层架构整理</h1>
<p>验收：${ok ? '通过' : '未通过'}。生产顶层项目 ${beforeRoots.length} → ${afterRoots.length}；核心回归 ${esc(tests)} 项通过，新 PID ${esc(pid)}，<code>/graph-ui</code>：${esc(graphUi)}。</p>
<p>FU5 的提示只允许合并，没有要求覆盖完整目录或检查最后剩几个顶层。用现有数据复跑旧构建器，56 张顶层卡均可进入骨架；没有保存首轮完整输入，不能确认首轮裁了哪张。旧轮写入了一组项目改挂，证明校验没有全面拦截。两张手工锁定的「新项目」则确实不能自动移走。</p>
<p>顶层超过 15 个时，先给 Sol 完整目录、项目摘要、子项目标题和父级锁。仍走共享的每滚动 60 分钟最多 5 次额度；原待处理任务留到后续轮。写入前检查项目数、父级和循环引用。常规改名要求保留原主题、对象和范围，并区分项目与任务标题。</p>
<p>快照 <code>${esc(basename(snapshotPath))}</code>。生产分组 <code>${esc(groupId)}</code>，调用 ${esc(finish?.calls ?? 0)} 次，输入 ${esc(request?.input)} token（${esc(request?.inputBytes)} 字节），结果 ${esc(request?.outcome)}。新建 ${esc(finish?.merged ?? 0)} 个大项目，改挂 ${esc(finish?.moved ?? 0)} 张原卡，删除 ${removed} 张，改名 ${renamed} 张。内存副本使用原分组一键撤销，核对 ${undoCount} 项变更及完整顶层，生产未执行撤销。</p>
<h2>指定合并核对</h2>
${table(['项目','原卡','实际直接父级（对应顺序）','结果'], blocks)}
<h2>保留的手工项目</h2>
${table(['原卡','锁定状态','原子卡','实跑结果'], placeholders)}
<details open><summary>合并前完整清单（${beforeRoots.length} 项）</summary>${listing(beforeRoots)}</details>
<details open><summary>合并后完整清单（${afterRoots.length} 项）</summary>${listing(afterRoots)}</details>
<h2>各大类接收的原项目</h2>
${[...groupedRoots].sort(([a], [b]) => sortTitle(after.get(a), after.get(b))).map(([id, rows]) =>
  `<details open><summary>${esc(title(after.get(id)))}（接收 ${rows.length} 项${before.has(id) ? '，已有项目' : '，新建大类'}）</summary>${table(['原顶层项目','实际直接父级'], rows)}</details>`).join('\n')}
<h2>FU5 改名抽查</h2>
${table(['原标题','FU5 新标题','判断','对照原卡摘要或子项'], names)}
</html>`;
writeFileSync(out, html, 'utf8');
console.log(JSON.stringify({ ok, before: beforeRoots.length, after: afterRoots.length, undoCount, blocks, placeholders,
  groups: [...groupedRoots].map(([id, rows]) => [title(after.get(id)), rows.length]),
  call: { outcome: request?.outcome, input: request?.input, bytes: request?.inputBytes, status: request?.status },
  removed, renamed, moves: finish?.moved, created: finish?.merged }));
live.close();
snapshot.close();
