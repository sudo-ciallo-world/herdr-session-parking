const escape = value => String(value ?? '').replace(/[&<>"']/g,
  char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const names = {
  quick: '快速整理', reorganization: '重整理', priority: '优先级',
  steps: '整份步骤', refine: '拆细', summary: '状态总结',
};

export function usagePage(rows) {
  const fields = ['日期','模型','用途','次数','成功','失败','拦截','拦截估算输入 tokens','输入 tokens','缓存 tokens','输出 tokens','估算花费','平均毫秒'];
  const body = rows.map(row => `<tr>${[
    row.day, row.model, names[row.purpose] ?? row.purpose, row.count, row.success, row.failure,
    row.skipped ?? 0, row.skippedEstimatedInput ?? 0,
    row.input, row.cache, row.output,
    row.priced ? row.cost.toFixed(4) + (row.priced < row.count ? '（部分）' : '') : '未提供',
    row.averageMs.toFixed(0),
  ].map(value => `<td>${escape(value)}</td>`).join('')}</tr>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Session Graph 用量</title>
<style>body{font:15px system-ui;margin:1rem;color:#242424}table{border-collapse:collapse}th,td{border:1px solid #ddd;padding:.4rem;text-align:left}main{overflow:auto}</style>
<h1>Session Graph 用量</h1><main><table><thead><tr>${fields.map(value => `<th>${value}</th>`).join('')}</tr></thead>
<tbody>${body || `<tr><td colspan="${fields.length}">暂无用量</td></tr>`}</tbody></table></main></html>`;
}
