export const WEB_CAPTURE_KEY = 'notice:web-capture-health';
const sites = ['chatgpt.com', 'claude.ai'];

export function captureHealth(store, input) {
  const missing = sites.filter(site => input.missing?.includes?.(site));
  const stale = sites.filter(site => !missing.includes(site) && input.stale?.includes?.(site));
  const text = missing.length ? `网页抓取已停：${missing.join('、')} 缺少站点权限` :
    stale.length ? `网页抓取未收到回报：${stale.join('、')}` : '';
  const old = store.row('meta', WEB_CAPTURE_KEY);
  if (JSON.stringify([missing, stale]) !== JSON.stringify([old?.data?.missing ?? [], old?.data?.stale ?? []])) {
    store.apply([{ entity: 'meta', id: WEB_CAPTURE_KEY, expectedVersion: old?.version ?? 0,
      data: { kind: 'web-capture', text, missing, stale, lastAt: store.clock() } }]);
  }
  return { ok: true };
}
