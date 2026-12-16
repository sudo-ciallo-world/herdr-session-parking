import { ownStatus, parkingAction } from './parking-policy.mjs';
import { childPanes, childRunningPanes } from './spawn-links.mjs';

// 监听器刚启动时用：找出在保留线上面、空闲、却不在待休眠队列里的会话。
// 待休眠请求只在拖动那一刻登记，存在 watcher-state.json 里；2026-11-25 断电后那份文件整份变成 NUL，
// 「论文2」「三日复盘」的请求跟着丢了，两个会话就一直留在线上面不休眠。
// 忙碌、刚完成、在等审批的会话布局会自己挪到线下，不在此列；子代理跟着父代理走，也不单独登记。
export function strandedAbove(snapshot, positions, pending, running = childRunningPanes(snapshot)) {
  const children = childPanes(snapshot);
  return [...positions].filter(([terminal, { pane, above }]) => above
    && !pending.has(terminal)
    && !children.has(pane.pane_id)
    && ownStatus(pane) === 'idle'
    && parkingAction(pane, { childRunning: running.has(pane.pane_id) }) === 'park')
    .map(([terminal, { pane }]) => ({ terminal, pane }));
}
