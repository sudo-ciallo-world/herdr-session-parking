import { closeSync, fstatSync, fsync, fsyncSync, ftruncateSync, mkdirSync, openSync, readSync, readdirSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const journalName = at => new Date(at).toISOString().slice(0, 10) + '.jsonl';
export const isJournal = name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name);

function tail(path, sync) {
  const fd = openSync(path, 'r+');
  try {
    if (sync) fsyncSync(fd);
    const size = fstatSync(fd).size;
    const chunk = Buffer.alloc(64 * 1024);
    let right = size, end = null;
    const pieces = [];
    while (right > 0) {
      const left = Math.max(0, right - chunk.length), length = right - left;
      if (readSync(fd, chunk, 0, length, left) !== length) throw new Error('Journal changed while reading');
      for (let i = length - 1; i >= 0; i--) {
        if (chunk[i] !== 10) continue;
        if (end === null) {
          end = left + i + 1;
          if (end !== size) { ftruncateSync(fd, end); fsyncSync(fd); }
          if (i > 0) pieces.unshift(Buffer.from(chunk.subarray(0, i)));
          const previous = pieces[0]?.lastIndexOf(10) ?? -1;
          if (previous >= 0) {
            pieces[0] = pieces[0].subarray(previous + 1);
            return sequence(pieces);
          }
          right = left;
          break;
        }
        pieces.unshift(Buffer.from(chunk.subarray(i + 1, length)));
        return sequence(pieces);
      }
      if (right === left) continue;
      if (end !== null) pieces.unshift(Buffer.from(chunk.subarray(0, length)));
      right = left;
    }
    if (end !== null) return sequence(pieces);
    if (size) { ftruncateSync(fd, 0); fsyncSync(fd); }
    return 0;
  } finally { closeSync(fd); }
}

function sequence(pieces) {
  const { seq } = JSON.parse(Buffer.concat(pieces).toString('utf8'));
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('Invalid journal tail');
  return seq;
}

export class Journal {
  constructor(dir, { onError = () => {} } = {}) {
    this.dir = dir;
    this.onError = onError;
    this.filesInUse = new Map();
    mkdirSync(dir, { recursive: true });
  }
  files() { return readdirSync(this.dir).filter(isJournal).sort(); }
  lastSeq({ sync = false } = {}) {
    for (const name of this.files().reverse()) {
      const seq = tail(join(this.dir, name), sync);
      if (seq) return seq;
    }
    return 0;
  }
  *ahead(at, seq) {
    // Only used after power loss, when a durable journal is ahead of the WAL.
    for (const name of this.files().filter(name => name >= journalName(at))) {
      const fd = openSync(join(this.dir, name), 'r+');
      try {
        const buf = Buffer.allocUnsafe(256 * 1024);
        let position = 0, offset = 0, carry = Buffer.alloc(0);
        for (let n; (n = readSync(fd, buf, 0, buf.length, position));) {
          position += n;
          const bytes = Buffer.concat([carry, buf.subarray(0, n)]);
          let start = 0;
          for (let end; (end = bytes.indexOf(10, start)) !== -1; start = end + 1) {
            const row = JSON.parse(bytes.subarray(start, end).toString('utf8'));
            if (row.seq > seq) yield { row, name, offset: offset + start };
          }
          offset += start;
          carry = bytes.subarray(start);
        }
      } finally { closeSync(fd); }
    }
  }
  truncate({ name, offset }) {
    const fd = openSync(join(this.dir, name), 'r+');
    try { ftruncateSync(fd, offset); fsyncSync(fd); } finally { closeSync(fd); }
  }
  append(rows) {
    let index = 0;
    while (index < rows.length) {
      const name = journalName(rows[index].at), lines = [];
      do { lines.push(JSON.stringify(rows[index++]) + '\n'); }
      while (index < rows.length && journalName(rows[index].at) === name);
      let entry = this.filesInUse.get(name);
      if (!entry) {
        entry = { fd: openSync(join(this.dir, name), 'a', 0o600), dirty: false, running: null };
        this.filesInUse.set(name, entry);
      }
      entry.dirty = true;
      this.scheduleSync();
      const bytes = Buffer.from(lines.join(''));
      for (let n = 0; n < bytes.length;) {
        const written = writeSync(entry.fd, bytes, n, bytes.length - n);
        if (!written) throw new Error('Journal made no write progress');
        n += written;
      }
    }
  }
  scheduleSync() {
    if (this.timer || this.closed) return;
    // One timer per dirty period; submit fsync off the event loop (< 2 ms to dispatch).
    // A slow disk can extend the durability window; do not queue overlapping flushes.
    this.timer = setTimeout(() => {
      this.timer = null;
      for (const [name, entry] of this.filesInUse) {
        if (!entry.dirty || entry.running) continue;
        entry.dirty = false;
        entry.running = new Promise(done => fsync(entry.fd, error => {
          entry.running = null;
          if (error) { entry.dirty = true; this.onError(error); }
          if (entry.dirty) this.scheduleSync();
          else if (!this.closed) { closeSync(entry.fd); this.filesInUse.delete(name); }
          done();
        }));
      }
    }, 1000);
    this.timer.unref();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    for (const [name, entry] of this.filesInUse) {
      // Shutdown runs on the main thread; do not close a descriptor during async fsync.
      if (entry.running) entry.running.then(() => this.closeEntry(name, entry));
      else this.closeEntry(name, entry);
    }
  }
  closeEntry(name, entry) {
    try { if (entry.dirty) fsyncSync(entry.fd); }
    catch (error) { this.onError(error); }
    finally { closeSync(entry.fd); this.filesInUse.delete(name); }
  }
}
