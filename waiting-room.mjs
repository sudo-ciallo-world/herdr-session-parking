import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { parentTabs } from './spawn-links.mjs';
import { separatorPanes } from './retention-layout.mjs';

const cwd = 'X:/projects/debug+dev';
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
const prompt = { agy: '>', claude: '❯', codex: '›' };
const emptyCodex = /^›(?:\s+Ask Codex to do anything)?$/;
const terminalReply = /^ *> *(?:\[\?2027;\d\$y|(?:\]?11|1);rgb:[\da-f]{4}\/[\da-f]{4}\/[\da-f]{4}) *\r?$/im;
// agent.start needs a unique command target. Sidebar metadata is independent of it.
const automaticName = (name, kind) => name?.match(/^(?:ready|wr)-(agy|claude|codex)-[0-9a-f]{8}$/)?.[1] === kind;

function inUse(p, busy) {
  return ['working', 'done', 'blocked'].includes(p.agent_status) || busy.has(p.pane_id)
    || p.tokens?.agy_db_state === 'working' || p.tokens?.bg_running === 'true';
}

// Only inspect a viewport at the bottom. Never persist its text.
export function emptyScreen(kind, screen) {
  const lines = screen.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const mark = prompt[kind];
  const i = lines.findLastIndex(s => s.startsWith(mark));
  if (i < 1) return false;
  const before = lines.slice(0, i);
  const footer = lines.slice(i + 1).join(' ');
  if (kind === 'codex') {
    return emptyCodex.test(lines[i])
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
  let process_info;
  try {
    ({ process_info } = await pipe.call('pane.process_info', { pane_id: pane.pane_id }));
  } catch (error) {
    if (error.code === 'timeout') return false;
    throw error;
  }
  // The API omits empty process lists while the shell hands off to the harness.
  return (process_info?.foreground_processes ?? []).some(proc => {
    if (proc.name?.toLowerCase().replace(/\.exe$/, '') !== pane.agent || !inProject(proc.cwd)) return false;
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
    // Keep in-flight launches, but ignore the obsolete per-use refill queue.
    this.jobs = saved.jobs ?? {};
    this.attempts = saved.attempts ?? {};
    this.stalled = saved.stalled ?? {};
    this.missing = {};
    this.uncertain = new Map();
    this.verified = new Set();
  }

  toJSON() {
    return { slots: this.slots, jobs: this.jobs, attempts: this.attempts, stalled: this.stalled };
  }

  async syncNames(pipe, snapshot, workspace) {
    const managed = new Set();
    const names = new Map(snapshot.agents?.map(a => [a.pane_id, a.name]));
    for (const p of snapshot.panes) {
      if (p.workspace_id !== workspace || !inProject(p.cwd) || !kinds.includes(p.agent)
          || p.tokens?.spawned_by || p.tokens?.session_parked) continue;
      const name = names.get(p.pane_id);
      const owned = automaticName(name, p.agent) || (name === p.agent &&
        (this.jobs[p.agent]?.terminal === p.terminal_id || p.tokens?.waiting_alias === name));
      if (owned || name?.startsWith(`ready-${p.agent}-`)) managed.add(p.pane_id);
      const old = p.tokens?.waiting_alias;
      if (owned && (!p.display_agent || p.display_agent === p.agent)) {
        if (p.display_agent === p.agent && old === name) continue;
      } else if (!old || owned) continue;
      try {
        await pipe.call('pane.report_metadata', { pane_id: p.pane_id, agent: p.agent, source,
          ...(owned ? { display_agent: p.agent } : { clear_display_agent: true }),
          tokens: { waiting_alias: owned ? name : null } });
      } catch (error) {
        this.log('waiting-name-error', { pane: p.pane_id, error: error.message });
      }
    }
    return managed;
  }

  async candidates(pipe, snapshot, workspace, excluded, busy) {
    const managed = await this.syncNames(pipe, snapshot, workspace);
    const parents = new Set(parentTabs(snapshot).values());
    const panes = snapshot.panes.filter(p => p.workspace_id === workspace && inProject(p.cwd)
      && kinds.includes(p.agent) && ['idle', 'unknown'].includes(p.agent_status) && !p.tokens?.spawned_by
      && !p.scroll?.offset_from_bottom
      && !parents.has(p.tab_id) && !p.tokens?.session_parked && !p.tokens?.parking_hold
      && !excluded.has(p.terminal_id) && !busy.has(p.pane_id)
      && p.tokens?.agy_db_state !== 'working' && p.tokens?.bg_running !== 'true'
      && snapshot.panes.filter(q => q.tab_id === p.tab_id).length === 1);
    const uncertain = new Set();
    const noisy = new Set();
    const ready = (await Promise.all(panes.map(async p => {
      const screen = await screenOf(pipe, p.pane_id);
      if (!emptyScreen(p.agent, screen)) {
        if (p.agent === 'agy' && terminalReply.test(screen)) noisy.add(p.terminal_id);
        // A redraw can expose the empty prompt before its header or footer.
        // Defer known blanks and new automated launches, not old idle chats.
        if (this.jobs[p.agent]?.terminal === p.terminal_id ||
            (managed.has(p.pane_id) && !p.agent_session?.value && !p.title) ||
            this.slots[p.agent]?.some(slot => slot.terminal === p.terminal_id)) {
          const mark = prompt[p.agent];
          const line = screen.split(/\r?\n/).findLast(s => s.trimStart().startsWith(mark))?.trim();
          if (!line || line === mark || (p.agent === 'codex' && emptyCodex.test(line))) {
            uncertain.add(p.terminal_id);
          }
        }
        return null;
      }
      if (p.agent_status === 'unknown' || ((managed.has(p.pane_id) || this.jobs[p.agent]?.terminal === p.terminal_id)
        && !this.verified.has(identity(p)) && !await correctLaunch(pipe, p))) {
        uncertain.add(p.terminal_id);
        return null;
      }
      return p;
    }))).filter(Boolean);
    this.verified = new Set(ready.map(identity));
    return { ready, uncertain, noisy };
  }

  async reconcile(pipe, snapshot, { workspace, excluded, busy, allowStart }, now = Date.now()) {
    if (!workspace || snapshot.workspaces.find(w => w.label === 'debug+dev')?.workspace_id !== workspace)
      return { snapshot, tabs: [] };
    snapshot = await ensureMarker(pipe, snapshot, workspace);
    const { ready, uncertain, noisy } = await this.candidates(pipe, snapshot, workspace, excluded, busy);
    const liveById = new Map(snapshot.panes.map(p => [p.terminal_id, p]));
    this.uncertain = new Map([...uncertain].map(id => [id, this.uncertain.get(id) ?? now]));
    const tabs = [];
    for (const kind of kinds) {
      const options = ready.filter(p => p.agent === kind);
      const blanks = new Set(options.map(p => p.terminal_id));
      const job = this.jobs[kind];
      const updating = (this.slots[kind] ?? []).filter(({ terminal }) =>
        uncertain.has(terminal) && now - this.uncertain.get(terminal) < 15000);
      if (options.length || updating.length) {
        this.slots[kind] = [...options.map(p => ({ terminal: p.terminal_id, pane: p.pane_id })), ...updating];
        tabs.push(...options.map(p => p.tab_id));
      } else delete this.slots[kind];
      const stalled = liveById.get(this.stalled[kind]);
      if (!stalled || blanks.has(stalled.terminal_id) || inUse(stalled, busy)) delete this.stalled[kind];
      if (job) {
        const live = liveById.get(job.terminal);
        const taken = live && (live.agent && live.agent !== kind || live.agent === kind
          && ['working', 'done'].includes(live.agent_status) && now >= job.until - 40000);
        if (blanks.has(job.terminal)) {
          delete this.stalled[kind];
          this.log('waiting-ready', { kind, pane: live.pane_id });
        } else if (!taken && (live || !job.terminal)) {
          // Codex can draw its prompt well before the footer and process list appear.
          const deadline = noisy.has(job.terminal) ? job.until - 40000 : job.until + 120000;
          if (now < deadline && (!job.error || live?.agent === kind || /timed out|timeout/i.test(job.error))) continue;
          // A loaded Windows host can leave the shell showing the launch
          // command even after the right executable has started. Check once
          // at timeout, before opening a second copy, not on every pass.
          if (live && !live.agent && !options.length && !job.extended &&
              now >= job.until + 120000 && now < job.until + 300000 &&
              await correctLaunch(pipe, { ...live, agent: kind })) {
            job.extended = true;
            this.log('waiting-slow-start', { kind, pane: live.pane_id });
          }
          if (job.extended && !noisy.has(job.terminal) && now < job.until + 300000) continue;
          // One fallback for an unrecognized startup (including leaked terminal replies).
          // Never type into it, close it or fill the workspace with retry tabs.
          if (live && !options.length && this.stalled[kind]) continue;
          if (live && !options.length) this.stalled[kind] = job.terminal;
          this.log('waiting-timeout', { kind, pane: live?.pane_id });
        }
        delete this.jobs[kind];
      }
      // Keep all user-created/reset blanks visible. Replenish the last vacancy
      // once per kind, even when several tabs were used during a single pass.
      if (options.length || [...this.uncertain].some(([id, since]) =>
          liveById.get(id)?.agent === kind && now - since < 15000)) {
        delete this.missing[kind];
        continue;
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
      pending.name = snapshot.agents?.some(a => a.name === kind)
        ? `wr-${kind}-${randomUUID().slice(0, 8)}` : kind;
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
      if (!/^PS X:\\projects\\debug\+dev>$/i.test(screen.split(/\r?\n/).at(-1))) continue;
      await pipe.call('agent.start', { pane_id: pane.pane_id, kind,
        name: job.name, args: commands[kind], timeout_ms: 45000 },
      { timeoutMs: 50000 });
      job.started = Date.now();
      return;
    }
    throw Error('No empty debug+dev PowerShell prompt');
  }
}
