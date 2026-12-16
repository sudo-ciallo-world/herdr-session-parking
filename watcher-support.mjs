import fs from 'node:fs';

export function reasonLine(error) {
  return String(error?.message ?? error).trim().split(/\r?\n/).filter(Boolean).at(-1)
    ?.replace(/^(?:RuntimeError|Error|FileNotFoundError):\s*/, '').slice(0, 500) || 'Unknown parking failure';
}

export function defer(item, error, now = Date.now()) {
  const reason = reasonLine(error);
  const changed = item.reason !== reason;
  item.failures = changed ? 1 : (item.failures || 0) + 1;
  item.reason = reason;
  item.retry_at = now + Math.min(60000, 1000 * 2 ** Math.min(item.failures - 1, 6));
  return changed;
}

export function appendLog(file, event, detail = {}, maxBytes = 4 * 1024 * 1024) {
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...detail }) + '\n';
  if (fs.existsSync(file) && fs.statSync(file).size + Buffer.byteLength(line) > maxBytes) {
    fs.rmSync(`${file}.4`, { force: true });
    for (let index = 3; index >= 1; index--) {
      if (fs.existsSync(`${file}.${index}`)) fs.renameSync(`${file}.${index}`, `${file}.${index + 1}`);
    }
    fs.renameSync(file, `${file}.1`);
  }
  fs.appendFileSync(file, line);
}
