const el = id => document.getElementById(id);
let token, loop, planTimer;
const notice = value => { el('notice').textContent = value; };
const request = (path, options = {}) => fetch(path, {
  ...options, cache: 'no-store', redirect: 'error',
  headers: { 'X-SG-Mobile-Token': token, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
});
function list(id, rows, label, add) {
  const items = rows.map(row => {
    const item = document.createElement('li');
    item.textContent = label(row);
    add?.(item, row);
    return item;
  });
  if (!items.length) {
    const item = document.createElement('li');
    item.textContent = '暂无';
    items.push(item);
  }
  el(id).replaceChildren(...items);
}
async function command(action, values) {
  const res = await request('/command', { method: 'POST',
    body: JSON.stringify({ id: crypto.randomUUID(), action, ...values }) });
  if (!res.ok || !(await res.json()).ok) throw Error('未确认操作，请重试');
}
function render(view) {
  const { focus } = view;
  el('focus').textContent = focus?.title || '当前未聚焦';
  clearTimeout(planTimer);
  const remaining = 5000 - (Date.now() - (focus?.planUpdatedAt || 0));
  el('plan').textContent = focus?.planState === 'planning' ? '正在更新步骤…'
    : focus?.planState === 'ready' && remaining > 0 ? '已更新' : '';
  if (el('plan').textContent === '已更新') planTimer = setTimeout(() => { el('plan').textContent = ''; }, remaining);
  list('steps', focus?.steps ?? [], row => (row.completed ? '已完成 · ' : '') + row.title);
  list('pending', view.pending, row => (row.frozen ? '已冻结 · ' : '') + (row.title || row.conversationId), (item, row) => {
    if (row.sourceKind === 'agent' || row.frozen || !row.messageId) return;
    const button = document.createElement('button');
    button.textContent = '标为已处理';
    button.onclick = async () => {
      button.disabled = true;
      try {
        const { conversationId, messageId, completedAt } = row;
        await command('ack', { conversationId, messageId, completedAt });
      } catch (error) { notice(error.message); button.disabled = false; }
    };
    item.append(button);
  });
  list('waiting', view.waiting, row => row.title || row.id);
  list('inbox', view.inbox, row => row.title || row.id);
}
async function refresh(controller) {
  let cursor;
  while (!controller.signal.aborted) {
    try {
      const response = await request(cursor === undefined ? '/view' : `/view?since=${cursor}`, { signal: controller.signal });
      if (response.status === 401) { disconnect(); notice('配对码无效'); return; }
      if (response.status === 204) continue;
      if (!response.ok) throw Error('offline');
      const view = await response.json();
      if (controller.signal.aborted) return;
      cursor = view.seq;
      render(view);
      el('pair').hidden = true;
      el('view').hidden = false;
      notice('');
    } catch {
      if (controller.signal.aborted) return;
      notice('核心服务暂时无法连接');
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}
function disconnect() {
  loop?.abort();
  token = null;
  el('view').hidden = true;
  el('pair').hidden = false;
  el('token').value = '';
}
el('pair').onsubmit = event => {
  event.preventDefault();
  loop?.abort();
  token = el('token').value.trim();
  el('token').value = '';
  loop = new AbortController();
  void refresh(loop);
};
el('disconnect').onclick = disconnect;
el('capture').onsubmit = async event => {
  event.preventDefault();
  const input = el('text'), value = input.value;
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try { await command('capture', { text: value }); if (input.value === value) input.value = ''; }
  catch (error) { notice(error.message); }
  finally { button.disabled = false; }
};
