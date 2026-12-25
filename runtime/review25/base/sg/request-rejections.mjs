export function requestRejections({ now = Date.now, write = row => console.log(JSON.stringify(row)), windowMs = 60_000 } = {}) {
  const pending = new Map();
  const emit = ({ row, count }) => write({ ...row, count, at: new Date(now()).toISOString() });
  const timer = setInterval(() => {
    for (const [key, item] of pending) {
      if (now() - item.at < windowMs) continue;
      if (item.count) emit(item);
      pending.delete(key);
    }
  }, windowMs);
  timer.unref();
  return {
    record(row) {
      const key = JSON.stringify([row.status, row.method, row.path, row.origin, row.client]);
      const previous = pending.get(key);
      if (previous && now() - previous.at < windowMs) { previous.count++; return; }
      if (previous?.count) emit(previous);
      if (!previous && pending.size >= 256) return;
      emit({ row, count: 1 });
      pending.set(key, { row, count: 0, at: now() });
    },
    close() {
      clearInterval(timer);
      for (const item of pending.values()) if (item.count) emit(item);
      pending.clear();
    },
  };
}
