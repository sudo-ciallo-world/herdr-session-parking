import fs from 'node:fs';

// parking_state.save_json atomically replaces journals. The directory timestamp
// also protects the pass that runs before the asynchronous watch event arrives.
// Never cache a positive result, a partial read or an unavailable watcher.
export function cacheEmptyWakes(dir, scan) {
  let watcher, stamp, generation = 0;
  const invalidate = () => { stamp = undefined; ++generation; };
  const version = () => {
    const s = fs.statSync(dir, { bigint: true });
    return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}`;
  };
  return () => {
    let before;
    try {
      if (!watcher) {
        watcher = fs.watch(dir, {persistent:false}, invalidate);
        const stop = () => {
          invalidate();
          const previous = watcher;
          watcher = undefined;
          previous?.close();
        };
        watcher.once('error', stop);
        watcher.once('close', () => { invalidate(); watcher = undefined; });
      }
      before = version();
      if (before === stamp) return new Map();
    } catch {
      invalidate();
      return scan(invalidate);
    }
    stamp = undefined;
    const start = generation;
    const wakes = scan(invalidate);
    if (!wakes.size && start === generation) {
      try { if (before === version()) stamp = before; } catch { invalidate(); }
    }
    return wakes;
  };
}
