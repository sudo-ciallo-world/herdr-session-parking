import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Each Herdr server has its own inbox. The hook publishes by atomic rename so
// one burst (e.g. answer followed immediately by stop) is read in order.
export class AgyEvents {
  constructor(runtime, socket, log = () => {}) {
    const key = createHash('sha256').update(socket.toLowerCase()).digest('hex').slice(0, 20);
    this.dir = path.join(runtime, 'agy-events', key);
    this.log = log;
    this.pending = new Map();
    this.live = new Set();
    this.watchers = [];
    this.dirty = true;
    this.lastScan = 0;
  }

  watch(root, schedule) {
    const watch = (dir, onFile) => {
      const failed = e => this.log('agy-watch-unavailable', { code: e.code });
      try {
        const handle = fs.watch(dir, { persistent: false }, (_, file) => onFile(file));
        handle.on('error', failed);
        this.watchers.push(handle);
      } catch (e) { failed(e); }
    };
    try { fs.mkdirSync(this.dir, { recursive: true }); }
    catch (e) { this.log('agy-inbox-unavailable', { code: e.code }); }
    watch(this.dir, file => {
      if (!file || file.endsWith('.json')) { this.dirty = true; schedule(); }
    });
    // AGY writes step 14 on submit even in previously opened CLI sessions.
    // Only wake for idle/waiting conversations, never per streaming token.
    watch(path.join(root, 'conversations'), file => {
      const id = file?.match(/^([a-f0-9-]{36})\.db(?:-wal)?$/i)?.[1];
      if (this.live.has(id)) schedule();
    });
  }

  close() { for (const handle of this.watchers) handle.close(); }

  drain(now) {
    this.live.clear();
    for (const [k, item] of this.pending) if (now - item.at > 15_000) this.pending.delete(k);
    if (!this.dirty && now - this.lastScan < 3_000) return;
    this.dirty = false;
    this.lastScan = now;
    let files;
    try { files = fs.readdirSync(this.dir); } catch { return; }
    for (const name of files.sort()) {
      if (!/^\d{19}-\d+\.json$/.test(name)) continue;
      const file = path.join(this.dir, name);
      let row;
      try {
        row = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.unlinkSync(file);
      } catch (e) {
        this.log('agy-inbox-invalid', { code: e.code ?? 'JSON' });
        continue;
      }
      if (!Number.isSafeInteger(row?.at) || row.at > now + 1000 || now - row.at > 15_000 ||
          !['ask', 'answer', 'stop'].includes(row.event)) continue;
      const key = `${row.pane}/${row.id}`;
      const old = this.pending.get(key);
      if (old && (old.at > row.at || (old.event === 'ask' && row.event === 'answer' && old.call !== row.call))) continue;
      this.pending.set(key, row);
    }
  }

  take(pane, id) {
    const key = `${pane.pane_id}/${id}`;
    const row = this.pending.get(key);
    this.pending.delete(key);
    return row;
  }
}

// Bind a callback to the observed step. A later submit, retry or completed
// question supersedes it, even when AGY didn't run the corresponding hook.
export function turnSignal(db, previous, event, now) {
  const idx = db?.idx;
  let signal = previous;
  if (event && (!previous || event.at >= previous.at)) {
    if (event.event !== 'answer' || previous?.event !== 'ask' || previous.call === event.call) {
      signal = { ...event, idx };
    }
  }
  if (!signal) return;
  const age = now - signal.at;
  if (age > 15_000 && !db) return;
  if (db && signal.idx !== undefined && idx !== signal.idx) return;
  if (signal.event === 'ask') {
    if (age > 2500 && !db?.waiting) return;
    return { ...signal, idx, status: 'blocked' };
  }
  if (signal.event === 'answer') {
    if (age > 2500) return;
    return { ...signal, idx, status: 'working' };
  }
  if (db && !db.final && !db.failed) return;
  return { ...signal, idx, status: signal.error || db?.failed ? 'unknown' : 'idle' };
}
