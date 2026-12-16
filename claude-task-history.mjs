import fs from 'node:fs';
import path from 'node:path';

const MAX_READ = 512 * 1024;
const VALID_ID = /^[a-z0-9_-]{1,100}$/i;
const watch = new Map();

export function taskEvents(row) {
  const contents = row?.message?.content ?? row?.content;
  const blocks = Array.isArray(contents) ? contents : [{ text: contents }];
  const stopped = new Map();
  const ended = new Set();
  const results = [];
  for (const block of blocks) {
    if (block?.type === 'tool_use' && block.name === 'TaskStop'
      && VALID_ID.test(block.input?.task_id ?? '') && typeof block.id === 'string') {
      stopped.set(block.id, block.input.task_id);
    }
    if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      results.push([block.tool_use_id, !block.is_error]);
    }
    if ((row.type === 'user' || row.type === 'system') && typeof block?.text === 'string') {
      for (const part of block.text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
        const id = /<task-id>\s*([a-z0-9_-]{1,100})\s*<\/task-id>/i.exec(part[1])?.[1];
        if (id && /<status>\s*(?:completed|failed|killed|stopped|cancelled)\s*<\/status>/i.test(part[1])) ended.add(id);
      }
    }
  }
  return { stopped, ended, results };
}

function locate(root, id, cwd) {
  if (!VALID_ID.test(id ?? '')) return null;
  if (cwd) {
    const preferred = path.join(root, cwd.replace(/[^a-zA-Z0-9-]/g, '-'), `${id}.jsonl`);
    if (fs.existsSync(preferred)) return preferred;
  }
  return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory())
    .map(d => path.join(root, d.name, `${id}.jsonl`)).find(file => fs.existsSync(file));
}

export function pruneTaskHistory(active) {
  for (const key of watch.keys()) if (!active.has(key)) watch.delete(key);
}

export function endedTasks(root, id, cwd, taskIds) {
  const key = `${root}:${id}`;
  const wanted = new Set(taskIds);
  let entry = watch.get(key) || { offset: 0, ended: new Set(), stopped: new Map(), tail: '' };
  watch.set(key, entry);
  for (const task of entry.ended) if (!wanted.has(task)) entry.ended.delete(task);
  try {
    entry.file ||= locate(root, id, cwd);
    if (!entry.file) return entry.ended;
    const fd = fs.openSync(entry.file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (entry.ino !== stat.ino || stat.size < entry.offset) {
        entry = { file: entry.file, ino: stat.ino, offset: Math.max(0, stat.size - MAX_READ),
          ended: new Set(), stopped: new Map(), tail: '', skipFirst: stat.size > MAX_READ };
        watch.set(key, entry);
      }
      const len = Math.min(stat.size - entry.offset, MAX_READ);
      if (!len) return entry.ended;
      const buffer = Buffer.allocUnsafe(len);
      entry.offset += fs.readSync(fd, buffer, 0, len, entry.offset);
      const lines = (entry.tail + buffer.toString('utf8')).split('\n');
      entry.tail = lines.pop();
      if (entry.skipFirst) { lines.shift(); entry.skipFirst = !lines.length && entry.tail.length > 0; }
      if (entry.tail.length > MAX_READ) { entry.tail = ''; entry.skipFirst = true; }
      for (const line of lines) {
        if (!/TaskStop|tool_result|task-notification/.test(line)) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.sessionId && row.sessionId !== id) continue;
        const events = taskEvents(row);
        for (const task of events.ended) if (wanted.has(task)) entry.ended.add(task);
        for (const [call, task] of events.stopped) if (wanted.has(task)) entry.stopped.set(call, task);
        for (const [call, success] of events.results) {
          const task = entry.stopped.get(call);
          if (task && success) entry.ended.add(task);
          entry.stopped.delete(call);
        }
        while (entry.stopped.size > 128) entry.stopped.delete(entry.stopped.keys().next().value);
      }
    } finally { fs.closeSync(fd); }
  } catch { /* A partial or temporarily unavailable transcript never cancels a task. */ }
  return entry.ended;
}
