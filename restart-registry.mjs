import fs from 'node:fs';
import path from 'node:path';

export const emptyRegistry = () => ({ version: 1, server: null, panes: {}, recovery: null });
const text = value => typeof value === 'string' && value.length > 0;
export const sameCwd = (a, b) => text(a) && text(b)
  && path.win32.normalize(a).replace(/\\+$/, '').toLowerCase()
    === path.win32.normalize(b).replace(/\\+$/, '').toLowerCase();
const safeArg = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(value);
// Launch options besides model and mode that must survive a restart. Paths may hold spaces and
// backslashes, never quotes or shell characters, because manual sessions are typed into PowerShell.
const switches = new Set(['--dangerously-skip-permissions', '--sandbox']);
const safePath = value => typeof value === 'string' && /^[a-zA-Z]:[\\/][^"'`$;|&<>*?\r\n\0]*$/.test(value);
const safeExtra = extra => Array.isArray(extra) && extra.every((arg, i) =>
  switches.has(arg) || (arg === '--add-dir' ? safePath(extra[i + 1]) : extra[i - 1] === '--add-dir' && safePath(arg)));
export const shellArg = arg => /^[a-zA-Z0-9_.:-]+$/.test(arg) ? arg : `'${arg}'`;

export function loadRegistry(file, report = () => {}) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.version !== 1 || !data.panes || Array.isArray(data.panes)
        || typeof data.panes !== 'object' || Object.entries(data.panes).some(([id, row]) =>
          row?.pane_id !== id || row.agy && typeof row.agy.running !== 'boolean')
        || data.server !== null && !text(data.server)
        || data.recovery !== null && (!Array.isArray(data.recovery?.links)
          || !Array.isArray(data.recovery?.agy) || !Number.isFinite(data.recovery?.next)
          || !Number.isFinite(data.recovery?.until))) throw new Error('invalid registry');
    return data;
  } catch (error) {
    if (error.code !== 'ENOENT') report('restart-registry-invalid', { message: error.message });
    return emptyRegistry();
  }
}

export function saveRegistry(file, data) {
  const temporary = `${file}.tmp`;
  const fd = fs.openSync(temporary, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, file);
}

export function parkedPanes(runtime) {
  const folder = path.join(runtime, 'parked');
  try {
    return new Set(fs.readdirSync(folder).filter(name => name.endsWith('.json')).map(name => {
      const row = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
      if (!text(row?.pane?.pane_id)) throw new Error(`invalid parking record: ${name}`);
      return row.pane.pane_id;
    }));
  } catch (error) {
    if (error.code === 'ENOENT' && error.path === folder) return new Set();
    throw error;
  }
}

function agyArguments(info) {
  const matches = info?.foreground_processes?.filter(process =>
    /^(?:agy|antigravity)(?:\.exe)?$/i.test(process.name ?? '') && Array.isArray(process.argv));
  if (matches?.length !== 1) return null;
  const result = { extra: [] };
  const names = { '--conversation': 'session', '--model': 'model', '--mode': 'mode' };
  const argv = matches[0].argv.slice(1);
  for (let i = 0; i < argv.length; i++) {
    const [flag, ...inline] = argv[i].split('=');
    if (switches.has(flag) && inline.join('=') !== 'false') result.extra.push(flag);
    if (flag === '--add-dir') {
      const folder = inline.length ? inline.join('=') : argv[++i];
      if (safePath(folder)) result.extra.push(flag, folder);
      continue;
    }
    if (!Object.hasOwn(names, flag)) continue;
    const value = inline.length ? inline.join('=') : argv[++i];
    if (safeArg(value)) result[names[flag]] = value;
  }
  return result;
}

export async function observeRegistry(snapshot, prior, processInfo, keep = new Set(), fresh = () => true) {
  const tabs = new Map(snapshot.tabs.map(tab => [tab.tab_id, tab.label]));
  const names = new Map(snapshot.agents.filter(agent => agent.agent === 'agy')
    .map(agent => [agent.pane_id, agent.name ?? null]));
  const panes = {};
  for (const pane of snapshot.panes) {
    const id = pane.pane_id;
    const old = Object.hasOwn(prior, id) ? prior[id] : undefined;
    const token = pane.tokens?.agy_title_session || null;
    const name = names.get(id) ?? null;
    let agy = old?.agy ? { ...old.agy, running: false } : null;
    if (pane.agent === 'agy' && pane.tokens?.session_parked !== 'true') {
      const known = old?.agy;
      const same = known?.running && known.terminal_id === pane.terminal_id
        && known.token === token && known.name === name && known.extra && known.launch_known;
      const args = same && fresh(id) ? null : agyArguments(await processInfo(id));
      if (same && !args) {
        agy = known;
      } else {
        agy = {
          running: true, token, terminal_id: pane.terminal_id, name,
          launch: name ? 'agent-start' : 'manual',
          session: token ?? args?.session ?? null,
          model: args?.model ?? null, mode: args?.mode ?? null, extra: args?.extra ?? [],
          launch_known: args !== null,
        };
      }
    }
    if (keep.has(id) && !pane.agent && old?.agy?.running) agy = old.agy;
    Object.defineProperty(panes, id, { configurable: true, enumerable: true, writable: true, value: {
      pane_id: id, cwd: pane.cwd ?? null, label: tabs.get(pane.tab_id) ?? null,
      spawned_by: pane.tokens?.spawned_by || (keep.has(id) ? old?.spawned_by : null) || null,
      agent: pane.agent ?? (agy?.running ? 'agy' : null), agy,
    } });
  }
  return panes;
}

export function planRecovery(snapshot, rows, parked, restrict) {
  const live = new Map(snapshot.panes.map(pane => [pane.pane_id, pane]));
  const links = [], agy = [], skipped = [];
  for (const row of Object.values(rows)) {
    const id = row.pane_id;
    const pane = live.get(id);
    const link = row.spawned_by && !pane?.tokens?.spawned_by && (!restrict || restrict.links.includes(id));
    const running = row.agy?.running && (!restrict || restrict.agy.includes(id));
    if (!link && !running) continue;
    const reason = !pane ? 'pane-gone' : !sameCwd(pane.cwd, row.cwd) ? 'cwd-mismatch'
      : parked.has(id) || pane.tokens?.session_parked === 'true' ? 'parked' : null;
    if (reason) {
      skipped.push({ pane: id, reason });
      continue;
    }
    if (link) links.push({ pane: id, terminal: pane.terminal_id, parent: row.spawned_by, cwd: row.cwd });
    if (!running || (pane.agent === 'agy' && pane.tokens?.agy_title_session === row.agy.session)) continue;
    const saved = row.agy;
    const blocked = pane.agent ? 'agent-present' : pane.terminal_id === saved.terminal_id ? 'same-terminal'
      : !saved.launch_known || !safeArg(saved.session)
      || (saved.model !== null && !safeArg(saved.model)) || (saved.mode !== null && !safeArg(saved.mode))
      || !safeExtra(saved.extra ?? [])
      || !['manual', 'agent-start'].includes(saved.launch)
      || (saved.launch === 'agent-start' && !/^[a-z][a-z0-9_-]{0,31}$/.test(saved.name ?? ''))
      ? 'agy-launch-unknown' : null;
    if (blocked) skipped.push({ pane: id, reason: blocked });
    else agy.push({ pane: id, terminal: pane.terminal_id, cwd: row.cwd, ...saved });
  }
  return { links, agy, skipped };
}

export const resumeArgs = saved => [
  ...(saved.extra ?? []),
  '--conversation', saved.session,
  ...(saved.model ? ['--model', saved.model] : []),
  ...(saved.mode ? ['--mode', saved.mode] : []),
];

export function sameTarget(pane, entry) {
  return pane?.terminal_id === entry.terminal && sameCwd(pane.cwd, entry.cwd)
    && !pane.agent && !pane.tokens?.session_parked;
}
