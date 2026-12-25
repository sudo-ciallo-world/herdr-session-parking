// 12-23 用户定：一个任务下面的所有东西跟这个任务同一档；同一主题大类下的任务跟大类同一档
// （例：「AI 能力评测」是高，里面几张卡都是高，同档内只按逻辑顺序排）。副业/商业大类例外：
// 里面可以有高有中，最多比大类低一级。手动设的档永远优先。
// 「主题大类」= 里面六成以上的任务挂着长期目标（毕设、求职、副业、长期复利）。「设备运维」这种
// 什么都装的杂项类不算主题：一张高不会把几十张杂事一起抬成高，各张保留自己的档。
// 只在读取时换算，不写回 AI 的原始判断，所以不会越抬越高。
// 这个文件在 sg-core（priority-inherit.mjs）和扩展（priority-inherit.js）各一份，内容必须一字不差（有测试比对）。
const LEVEL = { low: 1, medium: 2, high: 3, extreme: 4 };
const NAME = ['', 'low', 'medium', 'high', 'extreme'];
const THEME_SHARE = 0.6;

// rows: { id, type, parent, hand, ai, channel, open }；hand = 手动档，ai = AI 判的档，
// channel = 长期目标通道（thesis/werkstudent/job/side/growth/none），open = 还没做完也没被排除，
// waiting = 在等别人：不带动大类的档，除非大类里只剩等待中的。
export function inheritTiers(rows) {
  const byId = new Map();
  for (const row of rows) byId.set(row.id, row);
  const level = value => LEVEL[value] || 0;
  const aiLevel = row => row.ai === 'extreme' ? 0 : level(row.ai);   // 极高只能手动给
  const chains = new Map();
  // 从自己到最顶层；断链或成环就停。
  const chain = row => {
    let found = chains.get(row.id);
    if (found) return found;
    found = [row];
    const seen = new Set([row.id]);
    for (let at = byId.get(row.parent); at && !seen.has(at.id); at = byId.get(at.parent)) { seen.add(at.id); found.push(at); }
    chains.set(row.id, found);
    return found;
  };
  const projectsAbove = line => line.filter(row => row.type === 'Project');
  // 装着别的大类的最顶层货架（如「就业与商业」）不往下传档位。
  const shelves = new Set();
  for (const row of byId.values()) {
    if (row.type !== 'Project') continue;
    const above = projectsAbove(chain(row)).slice(1);
    if (above.length && above.at(-1).id.startsWith('project:reorg:')) shelves.add(above.at(-1).id);
  }
  const category = line => projectsAbove(line).filter(up => !shelves.has(up.id)).at(-1);
  const themes = new Map();   // 大类 id → { total, goal, side }
  // 大类自己的档 = 里面没做完的任务里最高的 AI 档（手动把某一张调高，不会带着其他张一起涨）。
  const best = new Map(), bestWaiting = new Map();
  const lift = (id, value, into = best) => { if (value > (into.get(id) || 0)) into.set(id, value); };
  for (const row of byId.values()) {
    if (row.type === 'Project') lift(row.id, aiLevel(row));
    if (row.type !== 'Task' || !row.open) continue;
    const line = chain(row);
    if (line.slice(1).some(up => up.type === 'Task')) continue;
    const top = category(line);
    if (top) {
      const count = themes.get(top.id) || { total: 0, goal: 0, side: 0 };
      count.total++;
      if (row.channel && row.channel !== 'none') count.goal++;
      if (row.channel === 'side') count.side++;
      themes.set(top.id, count);
    }
    if (!level(row.hand)) for (const up of projectsAbove(line)) lift(up.id, aiLevel(row), row.waiting ? bestWaiting : best);
  }
  for (const row of byId.values()) {
    if (row.type !== 'Project' || !row.open) continue;
    for (const up of projectsAbove(chain(row)).slice(1)) lift(up.id, best.get(row.id) || 0);
  }
  for (const [id, value] of bestWaiting) if (!best.get(id)) best.set(id, value);
  const result = new Map();
  const resolve = row => {
    if (result.has(row.id)) return result.get(row.id);
    result.set(row.id, 0);   // 防成环
    const line = chain(row), hand = level(row.hand);
    const task = line.slice(1).find(up => up.type === 'Task');
    let value;
    if (hand) value = hand;
    else if (task) value = resolve(task);
    else {
      const above = projectsAbove(line.slice(1)).filter(up => !shelves.has(up.id));
      const own = row.type === 'Project' ? best.get(row.id) || 0 : aiLevel(row);
      const top = above.at(-1), count = top && themes.get(top.id);
      const near = count && count.goal >= count.total * THEME_SHARE ? Math.min(resolve(above[0]), 3) : 0;
      if (!near) value = own;
      else {
        const floor = Math.max(1, Math.min(resolve(top), 3) - 1);
        const loose = row.type === 'Project' || count.side > count.goal / 2;
        value = loose ? Math.min(near, Math.max(own, floor)) : near;
      }
    }
    result.set(row.id, value);
    return value;
  };
  for (const row of byId.values()) resolve(row);
  return new Map([...result].map(([id, value]) => [id, NAME[value] || null]));
}
