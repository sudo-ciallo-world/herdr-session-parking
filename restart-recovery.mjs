import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { emptyRegistry, loadRegistry, observeRegistry, parkedPanes, planRecovery,
  resumeArgs, sameCwd, shellArg, sameTarget, saveRegistry } from './restart-registry.mjs';

const exec = promisify(execFile);
const ownerScript = fileURLToPath(new URL('./restart-pipe-owner.py', import.meta.url));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export const pipePath = socket => socket.startsWith('\\\\.\\pipe\\') ? socket : '\\\\.\\pipe\\' + socket;
export async function pipeOwner(socket) {
  const { stdout } = await exec('C:\\Python314\\python.exe', [ownerScript], {
    timeout: 8000, windowsHide: true, env: { ...process.env, HERDR_SOCKET_PATH: socket },
  });
  if (!/^\d+:\d+\.\d+$/.test(stdout.trim())) throw new Error('Could not identify Herdr process');
  return stdout.trim();
}

export class RestartRecovery {
  constructor({ pipe, socket, runtime, log, notify }) {
    Object.assign(this, { pipe, socket, runtime, log, notify });
    this.file = path.join(runtime, 'restart-registry.json');
    this.data = loadRegistry(this.file, log);
    this.written = JSON.stringify(this.data);
    this.observed = new Map();
  }

  commit(data) {
    const signature = JSON.stringify(data);
    if (signature === this.written) return;
    saveRegistry(this.file, data);
    this.data = data;
    this.written = signature;
  }

  async ingest(snapshot, epoch, valid) {
    if (this.epoch !== epoch) {
      const server = await pipeOwner(this.socket);
      if (!valid()) return false;
      // The supplied snapshot can predate the owner check; get one from the new connection.
      snapshot = (await this.pipe.call('session.snapshot')).snapshot;
      if (!valid()) return false;
      if (this.data.server && this.data.server !== server) {
        const recovery = {
          links: Object.values(this.data.panes).filter(row => row.spawned_by).map(row => row.pane_id),
          agy: Object.values(this.data.panes).filter(row => row.agy?.running).map(row => row.pane_id),
          next: 0, until: Date.now() + 180000,
        };
        this.commit({ ...this.data, server, recovery });
        this.log('restart-herdr-changed', { server, links: recovery.links.length, agy: recovery.agy.length });
      } else if (!this.data.server) {
        this.commit({ ...emptyRegistry(), server });
      }
      this.epoch = epoch;
    }

    let changed = false;
    let recovery = this.data.recovery;
    if (recovery) {
      const plan = planRecovery(snapshot, this.data.panes, parkedPanes(this.runtime), recovery);
      for (const item of plan.skipped) this.log('restart-skip', item);
      const links = [];
      for (const item of plan.links) {
        if (!valid()) return changed;
        try {
          const { pane } = await this.pipe.call('pane.get', { pane_id: item.pane });
          if (!valid()) return changed;
          if (pane?.terminal_id !== item.terminal || !sameCwd(pane.cwd, item.cwd)
              || pane.tokens?.session_parked === 'true') {
            this.log('restart-skip', { pane: item.pane, reason: 'pane-changed' });
            continue;
          }
          if (pane.tokens?.spawned_by) continue;
          await this.pipe.call('pane.report_metadata', {
            pane_id: item.pane, source: 'custom:spawn-link', tokens: { spawned_by: item.parent },
          });
          this.log('restart-link-restored', { pane: item.pane, parent: item.parent });
          changed = true;
        } catch (error) {
          this.log('restart-link-failed', { pane: item.pane, message: error.message });
          if (Date.now() < recovery.until) links.push(item.pane);
        }
      }
      const agy = plan.agy.map(item => item.pane);
      if (changed) snapshot = (await this.pipe.call('session.snapshot')).snapshot;
      recovery = links.length || agy.length ? { ...recovery, links, agy } : null;
      if (recovery && Date.now() > recovery.until) {
        for (const pane of [...recovery.links, ...recovery.agy]) this.log('restart-skip', { pane, reason: 'expired' });
        recovery = null;
      }
    }

    const keep = new Set(recovery ? [...recovery.links, ...recovery.agy] : []);
    // An agy closed and reopened between two snapshots keeps its old row, so reread options now and then.
    const panes = await observeRegistry(snapshot, this.data.panes, async pane_id => {
      this.observed.set(pane_id, Date.now());
      try { return (await this.pipe.call('pane.process_info', { pane_id })).process_info; }
      catch (error) {
        this.log('restart-observe-failed', { pane: pane_id, message: error.message });
        return null;
      }
    }, keep, id => Date.now() - (this.observed.get(id) ?? 0) < 600000);
    if (!valid()) return changed;
    this.commit({ ...this.data, panes, recovery });
    if (recovery?.agy.length && Date.now() >= recovery.next && !this.checking) {
      const item = planRecovery(snapshot, panes, new Set(), recovery).agy[0];
      if (item) {
        const generation = this.data.server;
        this.checking = this.prepare(item, generation, valid).catch(error => {
          this.log('restart-agy-failed', { pane: item.pane, message: error.message });
        }).finally(() => { this.checking = null; if (valid()) this.notify(); });
      }
    }
    return changed;
  }

  async prepare(item, generation, valid) {
    const pane_id = item.pane;
    const current = () => valid() && this.data.server === generation
      && this.data.recovery?.agy.includes(pane_id);
    if (await pipeOwner(this.socket) !== generation || !current()) return;
    const { pane } = await this.pipe.call('pane.get', { pane_id });
    const parked = parkedPanes(this.runtime);
    let reason = parked.has(pane_id) ? 'parked' : !sameTarget(pane, item) ? 'pane-changed' : null;
    let retry = false;
    if (!reason) {
      const { process_info: info } = await this.pipe.call('pane.process_info', { pane_id });
      if (!info?.shell_pid || !info.foreground_processes?.length) {
        reason = 'shell-not-ready';
        retry = true;
      } else if (info.foreground_processes.some(process => process.pid !== info.shell_pid)) {
        reason = 'foreground-busy';
      } else {
        const { read } = await this.pipe.call('pane.read', { pane_id, source: 'recent_unwrapped', lines: 6 });
        const lines = (read?.text ?? '').trimEnd().split(/\r?\n/).filter(line => line.trim());
        if (!lines.length) { reason = 'shell-not-ready'; retry = true; }
        else if (!/^PS [^>]+>\s*$/i.test(lines.at(-1))) reason = 'shell-has-input-or-unknown-prompt';
      }
    }
    if (!current()) return;
    const recovery = this.data.recovery;
    // Commit dispatch before sending input so a watcher crash cannot send it twice.
    this.commit({ ...this.data, recovery: {
      ...recovery, next: Date.now() + (retry ? 1500 : 5000),
      agy: retry ? [...recovery.agy.filter(id => id !== pane_id), pane_id]
        : recovery.agy.filter(id => id !== pane_id),
    } });
    if (reason) {
      if (!retry) this.log('restart-skip', { pane: pane_id, reason });
      return;
    }
    this.log('restart-agy-dispatch', { pane: pane_id, launch: item.launch });
    void this.launch(item, valid).catch(error =>
      this.log('restart-agy-failed', { pane: pane_id, message: error.message }));
  }

  async launch(item, valid) {
    const pane_id = item.pane;
    const args = resumeArgs(item);
    if (item.launch === 'agent-start') {
      await this.pipe.call('agent.start', { pane_id, kind: 'agy', name: item.name, args, timeout_ms: 90000 },
        { timeoutMs: 95000 });
    } else {
      await this.pipe.call('pane.send_input', { pane_id, text: ['agy', ...args.map(shellArg)].join(' '), keys: ['enter'] });
    }
    for (let attempt = 0; attempt < 45 && valid(); attempt++) {
      const { pane } = await this.pipe.call('pane.get', { pane_id });
      if (pane?.terminal_id !== item.terminal) break;
      if (pane.agent === 'agy' && pane.tokens?.agy_title_session === item.session) {
        this.log('restart-agy-verified', { pane: pane_id, session: item.session, launch: item.launch });
        this.notify();
        return;
      }
      await delay(1000);
    }
    if (valid()) throw new Error('agy session token did not match after launch');
  }
}

export async function dryRun(pipe, socket, runtime) {
  const owner = await pipeOwner(socket);
  const file = path.join(runtime, 'restart-registry.json');
  const diagnostics = [];
  const saved = loadRegistry(file, (event, detail) => diagnostics.push({ event, ...detail }));
  const snapshot = (await pipe.call('session.snapshot')).snapshot;
  const rows = saved.server ? saved.panes : await observeRegistry(snapshot, {}, async pane_id =>
    (await pipe.call('pane.process_info', { pane_id })).process_info);
  const live = (await pipe.call('session.snapshot')).snapshot;
  if (await pipeOwner(socket) !== owner) throw new Error('Herdr changed during dry-run; run again');
  const plan = planRecovery(live, rows, parkedPanes(runtime));
  return {
    result: plan.links.length || plan.agy.length ? '有待恢复项' : '无事可做',
    registry: fs.existsSync(file) && saved.server ? 'disk' : 'in-memory',
    spawned_by: Object.values(rows).filter(row => row.spawned_by).length,
    agy_running: Object.values(rows).filter(row => row.agy?.running).length,
    agy_resumable: Object.values(rows).filter(row => row.agy?.running
      && row.agy.launch_known && row.agy.session).length,
    links: plan.links.length, launches: plan.agy.length, skipped: plan.skipped, diagnostics,
  };
}
