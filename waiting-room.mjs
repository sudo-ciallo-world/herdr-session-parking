import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { parentTabs } from './spawn-links.mjs';
import { separatorPanes } from './retention-layout.mjs';

const cwd = 'F:/work/debug+dev';
const inProject = dir => dir?.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() === cwd.toLowerCase();
export const commands = {
  agy: ['--dangerously-skip-permissions'],
  codex: ['--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust'],
  claude: ['--permission-mode', 'bypassPermissions'],
};
const kinds = Object.keys(commands);
const source = 'custom:waiting-room';
const caption = '━━━━━━━━━ 等 待 中 ━━━━━━━━━━';
const border = /^[─━]{5,}/;

// Only inspect a viewport at the bottom. Never persist its text.
export function emptyScreen(kind, screen) {
  const lines = screen.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const mark = { agy: '>', claude: '❯', codex: '›' }[kind];
  const i = lines.findLastIndex(s => s.startsWith(mark));
  if (i < 1) return false;
  const before = lines.slice(0, i);
  const footer = lines.slice(i + 1).join(' ');
  if (kind === 'codex') {
    return /^›(?:\s+Ask Codex to do anything)?$/.test(lines[i])
      && before.some(s => s.includes('OpenAI Codex (v'))
      && !before.some(s => s.startsWith(mark))
      && /Context 100% left\s*·\s*0 in\b/.test(footer)
      && /for shortcuts/.test(footer);
  }
  if (lines[i] !== mark || !border.test(lines[i-1]) || !border.test(lines[i+1])) return false;
  if (kind === 'agy') return before.some(s => s.includes('Antigravity CLI'))
    && /\bctx 0\//i.test(footer) && !before.some(s => /^>\s+\S/.test(s) && !/^> \/(new|clear|model)$/.test(s));
  const header = before.findLastIndex(s => /Claude Code v\d/.test(s));
  return header >= 0 && i - header <= 5 && !before.slice(header).some(s => s.startsWith('❯'))
    && /bypass permissions on|for shortcuts|shift\+tab to cycle/i.test(footer);
}

async function screenOf(pipe, pane_id) {
  const result = await pipe.call('pane.read', { pane_id, source: 'visible',
    format: 'text', strip_ansi: true });
  return (result.read ?? result).text ?? '';
}

export async function correctLaunch(pipe, pane) {
  const { process_info } = await pipe.call('pane.process_info', { pane_id: pane.pane_id });
  return process_info.foreground_processes.some(proc => {
    if (proc.name.toLowerCase().replace(/\.exe$/, '') !== pane.agent || !inProject(proc.cwd)) return false;
    const args = proc.argv ?? [];
    if (pane.agent === 'claude') return args[args.lastIndexOf('--permission-mode') + 1] === 'bypassPermissions'
      && args.includes('--permission-mode');
    return commands[pane.agent].every(arg => args.includes(arg));
  });
}

export function waitingMarker(snapshot, workspace) {
  return separatorPanes(snapshot, 'waiting-room', '等待中').find(p => p.workspace_id === workspace
    && (!p.agent || p.agent === 'maki') && snapshot.panes.filter(q => q.tab_id === p.tab_id).length === 1);
}

async function ensureMarker(pipe, snapshot, workspace) {
  let marker = waitingMarker(snapshot, workspace);
  if (marker?.agent === 'maki' && marker.tokens?.sidebar_separator === 'waiting-room'
      && marker.display_agent === caption) return snapshot;
  if (!marker) marker = (await pipe.call('tab.create', {
    workspace_id: workspace, cwd, label: '等待中', focus: false,
  })).root_pane;
  await pipe.call('pane.report_metadata', { pane_id: marker.pane_id, source,
    display_agent: caption, title: '─'.repeat(36), tokens: { sidebar_separator: 'waiting-room' } });
  await pipe.call('pane.report_agent', { pane_id: marker.pane_id, source, agent: 'maki', state: 'idle' });
  return (await pipe.call('session.snapshot')).snapshot;
}

const identity = p => [p.terminal_id, p.agent, p.agent_session?.value, p.tokens?.agy_title_session,
  p.tokens?.codex_new_title_session, p.tokens?.claude_title_session].join('/');

export class WaitingRoom {
  constructor({ notify, log, saved = {} }) {
    this.notify = notify;
    this.log = log;
    // Older watcher state held one object per kind.
    this.slots = Object.fromEntries(Object.entries(saved.slots ?? {})
      .map(([kind, rows]) => [kind, Array.isArray(rows) ? rows : [rows]]));
    this.jobs = saved.jobs ?? {};
    this.attempts = saved.attempts ?? {};
    this.missing = {};
    this.verified = new Set();
  }

  toJSON() {
    return { slots: this.slots, jobs: this.jobs, attempts: this.attempts };
  }

  async candidates(pipe, snapshot, workspace, excluded, busy) {
    const parents = new Set(parentTabs(snapshot).values());
    const panes = snapshot.panes.filter(p => p.workspace_id === workspace && inProject(p.cwd)
      && kinds.includes(p.agent) && p.agent_status === 'idle' && !p.tokens?.spawned_by
      && !p.scroll?.offset_from_bottom
      && !parents.has(p.tab_id) && !p.tokens?.session_parked && !p.tokens?.parking_hold
      && !excluded.has(p.terminal_id) && !busy.has(p.pane_id)
      && p.tokens?.agy_db_state !== 'working' && p.tokens?.bg_running !== 'true'
      && snapshot.panes.filter(q => q.tab_id === p.tab_id).length === 1);
    const managed = new Set(snapshot.agents?.filter(a => a.name?.startsWith('ready-')).map(a => a.pane_id));
    const ready = (await Promise.all(panes.map(async p => {
      if (!emptyScreen(p.agent, await screenOf(pipe, p.pane_id))) return null;
      if ((managed.has(p.pane_id) || this.jobs[p.agent]?.terminal === p.terminal_id)
        && !this.verified.has(identity(p)) && !await correctLaunch(pipe, p)) return null;
      return p;
    }))).filter(Boolean);
    this.verified = new Set(ready.map(identity));
    return ready;
  }

  async reconcile(pipe, snapshot, { workspace, excluded, busy, allowStart }, now = Date.now()) {
    if (!workspace || snapshot.workspaces.find(w => w.label === 'debug+dev')?.workspace_id !== workspace)
      return { snapshot, tabs: [] };
    snapshot = await ensureMarker(pipe, snapshot, workspace);
    const ready = await this.candidates(pipe, snapshot, workspace, excluded, busy);
    const tabs = [];
    for (const kind of kinds) {
      const options = ready.filter(p => p.agent === kind);
      const job = this.jobs[kind];
      // One is a refill threshold, never a limit on visible empty conversations.
      if (options.length) {
        this.slots[kind] = options.map(p => ({ terminal: p.terminal_id, pane: p.pane_id }));
        tabs.push(...options.map(p => p.tab_id));
        delete this.missing[kind];
        delete this.jobs[kind];
        continue;
      }
      delete this.slots[kind];
      if (job) {
        const live = snapshot.panes.find(p => p.terminal_id === job.terminal);
        // A startup/trust dialog or an unrecognized new UI must not spawn endless tabs.
        if (live && (!live.agent || now < job.until - 40000 || (live.agent === kind && live.agent_status !== 'working'
          && live.agent_status !== 'done' && !live.focused && !live.title))) continue;
        if (!job.terminal && now < job.until) continue;
        delete this.jobs[kind];
      }
      this.missing[kind] ??= now;
      if (!allowStart || now - this.missing[kind] < 1500) continue;
      const times = (this.attempts[kind] ?? []).filter(t => now - t < 60000);
      if (times.length >= 3) continue;
      this.attempts[kind] = [...times, now];
      const pending = this.jobs[kind] = { until: now + 60000 };
      // Creation is serialized with layout. Shell and harness startup must not block other moves.
      const { root_pane: pane } = await pipe.call('tab.create', {
        workspace_id: workspace, cwd, label: kind, focus: false,
      });
      pending.terminal = pane.terminal_id;
      delete this.missing[kind];
      this.log('waiting-created', { kind, pane: pane.pane_id });
      void this.launch(pipe, pane, kind, pending).catch(error => {
        pending.error = error.message;
        this.log('waiting-start-error', { kind, pane: pane.pane_id, error: error.message });
      }).finally(this.notify);
    }
    return { snapshot, tabs };
  }

  async launch(pipe, target, kind, job) {
    for (let i = 0; i < 40; i++) {
      await delay(350);
      const { pane } = await pipe.call('pane.get', { pane_id: target.pane_id });
      if (pane.terminal_id !== target.terminal_id || pane.workspace_id !== target.workspace_id
          || pane.focused || pane.agent || !inProject(pane.cwd)) throw Error('New terminal changed or wrong directory');
      const screen = (await screenOf(pipe, pane.pane_id)).trim();
      if (!screen) continue;
      if (!/^PS F:\\work\\debug\+dev>$/i.test(screen.split(/\r?\n/).at(-1))) continue;
      await pipe.call('agent.start', { pane_id: pane.pane_id, kind,
        name: `ready-${kind}-${randomUUID().slice(0, 8)}`, args: commands[kind], timeout_ms: 45000 },
      { timeoutMs: 50000 });
      job.started = Date.now();
      return;
    }
    throw Error('No empty debug+dev PowerShell prompt');
  }
}
