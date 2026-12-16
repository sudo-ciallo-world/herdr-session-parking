import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';
import { reconcileLayout } from './sidebar-layout.mjs';
import { parkingAction, sessionValue } from './parking-policy.mjs';
import { backgroundBusyPanes } from './background-tasks.mjs';
import { AgyReporter } from './agy-state.mjs';
import { childRunningPanes, descendantTabs, families, identities, orphanedChildTabs, OrphanLinks, spawnSource } from './spawn-links.mjs';
import { MovementState } from './movement-state.mjs';
import { strandedAbove } from './stranded-above.mjs';
import { RetentionWaker } from './retention-wake.mjs';
import { appendLog, defer, reasonLine } from './watcher-support.mjs';
import { RestartRecovery, pipePath } from './restart-recovery.mjs';
import {
  positionMap as workspacePositions, reconcileRetentionMarkers, retentionMarkers,
} from './retention-layout.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const runtime = process.env.HERDR_PARKING_RUNTIME || path.join(root, 'runtime');
const statePath = path.join(runtime, 'watcher-state.json');
const logPath = path.join(runtime, 'watcher.log');
const python = 'C:\\Python314\\python.exe';
let separatorTerminal;
let primaryWorkspace;
const baseSubscriptions = ['tab.moved', 'pane.moved', 'workspace.moved',
  'workspace.reordered', 'workspace.updated', 'workspace.created', 'workspace.closed',
  'pane.created', 'pane.closed', 'pane.exited',
  'tab.created', 'tab.closed', 'tab.renamed', 'pane.agent_detected', 'pane.updated'].map(type => ({ type }));

export function positionMap(snapshot) {
  return workspacePositions(snapshot, separatorTerminal, primaryWorkspace);
}

fs.mkdirSync(runtime, { recursive: true });
function loadSavedState() {
  if (!fs.existsSync(statePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (error) {
    // 断电后状态文件可能整份变成 NUL；挪走留证据，从空状态启动，不让监听器起不来。
    const backup = statePath + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
    try { fs.renameSync(statePath, backup); } catch {}
    appendLog(logPath, 'state-corrupt', { error: error.message, backup });
    return {};
  }
}
const saved = loadSavedState();
const movement = new MovementState();
let pending = new Map((saved.pending || []).map(item => [item.terminal_id, item]));
let stream;
let statusStream;
let connected = false;
let statusConnected = false;
let running = false;
let dirty = false;
let timer;
let retryTimer;
let subscriptionKey = '[]';
let completed = saved.parked_by_watcher || 0;
let lastError = null;
let sidebarLayout = null;
let frozen = [];
let retentionWorkspaces = [];
let startupRestoreComplete = false;
let startupRecovery = [];
let connectionEpoch = 0;
let startupAttempts = 0;
let startupRetryAt = 0;
let startupPromise;
const parkingJobs = new Map();
let connectedAt;
let layoutReadyAt;
let familyMemory = { epoch: -1, map: new Map() };

function frozenRecords() {
  const directory = path.join(runtime, 'frozen');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.json')).flatMap(name => {
    const file = path.join(directory, name);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return ['freezing', 'frozen', 'thawing'].includes(record.status) ? [{
      terminal_id: record.pane.terminal_id, pane_id: record.pane.pane_id,
      kind: record.kind, status: record.status, state_path: file,
    }] : [];
  });
}

function log(event, detail = {}) {
  appendLog(logPath, event, detail);
}

function save() {
  const state = {
    pid: process.pid, connected, status_connected: statusConnected,
    updated_at: new Date().toISOString(),
    separator_terminal: separatorTerminal, parked_by_watcher: completed,
    pending: [...pending.values()], last_error: lastError, stats: pipe.stats,
    sidebar_layout: sidebarLayout,
    frozen,
    retention_workspaces: retentionWorkspaces,
    startup_recovery: startupRecovery,
    startup_attempts: startupAttempts,
    connected_at: connectedAt, layout_ready_at: layoutReadyAt,
    recovery_running: !!startupPromise,
    positions: movement.positions ? [...movement.positions].map(([terminal, { pane, above }]) =>
      ({ terminal, pane_id: pane.pane_id, tab_id: pane.tab_id, above })) : [],
  };
  const temporary = statePath + '.tmp';
  const handle = fs.openSync(temporary, 'w');
  try {
    fs.writeSync(handle, JSON.stringify(state, null, 2));
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(temporary, statePath);
}

const pipe = new HerdrPipe({
  pipePath: pipePath(process.env.HERDR_SOCKET_PATH),
  logger: { warn: (message, detail) => log('pipe-warning', { message, ...detail }) },
  extraMethods: ['tab.create', 'tab.close', 'tab.move', 'pane.move', 'pane.report_agent', 'pane.release_agent', 'pane.report_metadata',
    'agent.start', 'pane.send_input'],
});
const restartRecovery = new RestartRecovery({
  pipe, socket: process.env.HERDR_SOCKET_PATH, runtime, log, notify: schedule,
});
const retentionWaker = new RetentionWaker({
  pipe, runtime, separator: separatorTerminal, workspace: primaryWorkspace,
});
const agyReporter = new AgyReporter();
const orphanLinks = new OrphanLinks();

function subscriptions(snapshot) {
  const extra = snapshot.panes.map(pane => pane.pane_id).sort().map(pane_id => ({
    type: 'pane.agent_status_changed', pane_id,
  }));
  const key = JSON.stringify(extra);
  if (key === subscriptionKey) return;
  subscriptionKey = key;
  if (statusStream) {
    statusStream.setSubscriptions(extra);
  } else {
    // Keep drag events connected while the per-pane status subscriptions change.
    statusStream = pipe.subscribe(extra, {
      reconnectMaxMs: 500,
      onEvent: event => {
        const paneId = event.data?.pane_id || event.data?.pane?.pane_id;
        for (const item of pending.values()) if (item.pane_id === paneId) item.retry_at = 0;
        schedule();
      },
      onStatus: (status, detail) => {
        statusConnected = status === 'connected';
        log('status-subscription', { status, detail });
        if (statusConnected) schedule();
        save();
      },
    });
  }
}

function parkingCommand(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [path.join(root, 'parking.py'), ...args],
      { windowsHide: true, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve(output.trim()) : reject(new Error(reasonLine(output))));
  });
}

async function reconcile() {
  if (running) { dirty = true; return; }
  running = true;
  // Capture before any await; newer moves belong to the next snapshot/pass.
  const moves = movement.take();
  let hasBgBusy = false;
  let hasAgy = false;
  let hasOrphanLinks = false;
  let registryFailed = false;
  try {
    let snapshot = (await pipe.call('session.snapshot')).snapshot;
    if (connected) {
      const epoch = connectionEpoch;
      try {
        if (await restartRecovery.ingest(snapshot, epoch, () => connected && connectionEpoch === epoch)) {
          snapshot = (await pipe.call('session.snapshot')).snapshot;
        }
      } catch (error) {
        registryFailed = true;
        log('restart-registry-error', { message: reasonLine(error) });
      }
      if (!connected || connectionEpoch !== epoch) return;
    }
    primaryWorkspace = snapshot.workspaces.find(item => item.label === 'debug+dev')?.workspace_id;
    separatorTerminal = undefined;
    snapshot = await reconcileRetentionMarkers(
      pipe, snapshot, separatorTerminal, primaryWorkspace);
    hasAgy = snapshot.panes.some(pane => pane.agent === 'agy' && pane.tokens?.session_parked !== 'true');
    const agyStates = await agyReporter.reconcile(pipe, snapshot);
    if (agyReporter.updated) snapshot = (await pipe.call('session.snapshot')).snapshot;
    const bgBusy = backgroundBusyPanes(snapshot, { agyStates });
    hasBgBusy = bgBusy.size > 0;
    retentionWorkspaces = [...retentionMarkers(
      snapshot, separatorTerminal, primaryWorkspace).keys()];
    retentionWaker.workspace = primaryWorkspace;
    let positions = positionMap(snapshot);
    for (const [terminal, item] of pending) {
      if (positions.has(terminal)) continue;
      const restored = [...positions.values()].find(({ pane }) =>
        pane.pane_id === item.pane_id
          && [undefined, item.session].includes(sessionValue(pane)));
      pending.delete(terminal);
      if (restored) {
        item.terminal_id = restored.pane.terminal_id;
        pending.set(item.terminal_id, item);
      }
    }
    frozen = frozenRecords();
    const thawedThisPass = new Set();
    for (const record of frozen) {
      const current = positions.get(record.terminal_id);
      if (current) {
        thawedThisPass.add(record.terminal_id);
        const output = await parkingCommand(['thaw', '--state', record.state_path]);
        log('legacy-freeze-recovered', { terminal: record.terminal_id, output });
        snapshot = (await pipe.call('session.snapshot')).snapshot;
        positions = positionMap(snapshot);
      }
    }
    if (movement.positions) {
      for (const [terminal, current] of positions) {
        const old = movement.positions.get(terminal);
        const moved = moves.some(event =>
          (event.event === 'tab_moved' || event.event === 'tab.moved')
            ? [old?.pane.tab_id, current.pane.tab_id].includes(event.data.tab_id)
            : event.data.pane?.terminal_id === terminal);
        if ((moved && current.above && old && !old.above)
            && parkingAction(current.pane) !== 'ignore') {
          pending.set(terminal, {
            terminal_id: terminal, pane_id: current.pane.pane_id,
            session: sessionValue(current.pane), requested_at: new Date().toISOString(),
          });
          log('crossed-above', { pane: current.pane.pane_id, terminal });
        }
      }
    } else {
      // 刚启动、还没有拖动基线：之前登记的待休眠请求可能随状态文件丢了，线上面的空闲会话重新登记。
      for (const { terminal, pane } of strandedAbove(snapshot, positions, pending, childRunningPanes(snapshot, bgBusy))) {
        pending.set(terminal, {
          terminal_id: terminal, pane_id: pane.pane_id,
          session: sessionValue(pane), requested_at: new Date().toISOString(),
        });
        log('stranded-above', { pane: pane.pane_id, terminal });
      }
    }
    for (const terminal of thawedThisPass) {
      const current = positions.get(terminal);
      if (current?.above && parkingAction(current.pane) !== 'ignore') {
        pending.set(terminal, {
          terminal_id: terminal, pane_id: current.pane.pane_id,
          session: sessionValue(current.pane), requested_at: new Date().toISOString(),
        });
      }
    }
    // User rule 2026-11-18: parking a parent parks its spawned children with it.
    const pendingTabs = new Set([...pending.keys()].map(t => positions.get(t)?.pane.tab_id).filter(Boolean));
    if (pendingTabs.size) {
      const followers = descendantTabs(snapshot, pendingTabs);
      for (const pane of snapshot.panes) {
        if (!followers.has(pane.tab_id) || pending.has(pane.terminal_id)) continue;
        if (pane.tokens?.session_parked === 'true' || parkingAction(pane) === 'ignore') continue;
        const parent = [...pending.values()].find(item => pendingTabs.has(
          positions.get(item.terminal_id)?.pane.tab_id));
        pending.set(pane.terminal_id, {
          terminal_id: pane.terminal_id, pane_id: pane.pane_id,
          session: sessionValue(pane), requested_at: new Date().toISOString(),
          follows: parent?.pane_id,
        });
        log('child-follows-park', { pane: pane.pane_id, parent: parent?.pane_id });
      }
    }
    // User rule 2026-11-18: closing a parent agent closes its spawned children.
    const allowFamilyCleanup = !registryFailed && !restartRecovery.data.recovery && connected
      && Date.now() - Date.parse(connectedAt) >= 180_000;
    if (allowFamilyCleanup && familyMemory.epoch === connectionEpoch) {
      for (const tab of orphanedChildTabs(familyMemory.map, snapshot)) {
        try {
          await pipe.call('tab.close', { tab_id: tab });
          log('child-closed-with-parent', { tab, parent: familyMemory.map.get(tab)?.parentTab });
        } catch (error) { log('child-close-failed', { tab, message: reasonLine(error) }); }
      }
      snapshot = (await pipe.call('session.snapshot')).snapshot;
    }
    {
      // Keep remembering a closed parent's family until its children are gone too.
      const next = families(snapshot);
      const tabs = new Set(snapshot.tabs.map(tab => tab.tab_id));
      if (familyMemory.epoch === connectionEpoch) {
        for (const [child, family] of familyMemory.map) {
          if (!next.has(child) && tabs.has(child)) next.set(child, family);
        }
      }
      familyMemory = { epoch: connectionEpoch, map: next };
    }
    hasOrphanLinks = snapshot.panes.some(p => p.tokens?.spawned_by);
    for (const stale of orphanLinks.observe(snapshot, connectionEpoch, allowFamilyCleanup)) {
      const fresh = (await pipe.call('session.snapshot')).snapshot;
      const live = fresh.panes.find(p => p.pane_id === stale.pane_id);
      const parent = stale.tokens.spawned_by;
      if (!connected || orphanLinks.epoch !== connectionEpoch
        || live?.terminal_id !== stale.terminal_id || live.tokens?.spawned_by !== parent
        || fresh.panes.some(p => identities(p).includes(parent))) continue;
      await pipe.call('pane.report_metadata', { pane_id: live.pane_id, source: spawnSource, tokens: { spawned_by: null } });
      log('orphan-link-cleared', { pane: live.pane_id });
      snapshot = (await pipe.call('session.snapshot')).snapshot;
    }
    movement.settle(positionMap(snapshot));
    subscriptions(snapshot);
    const layout = await reconcileLayout(
      pipe, snapshot, separatorTerminal, primaryWorkspace,
      { retainedTerminals: new Set(pending.keys()), bgBusy });
    snapshot = layout.snapshot;
    // Children only reach the retained side once the layout moved them under their parent.
    positions = positionMap(snapshot);
    sidebarLayout = layout.state;
    layoutReadyAt ||= new Date().toISOString();
    if (sidebarLayout.moves) log('sidebar-grouped', sidebarLayout);
    // Recovery runs independently; slow shells cannot block drag/layout events.
    if (!startupRestoreComplete && !startupPromise && Date.now() >= startupRetryAt) {
      const epoch = connectionEpoch;
      startupPromise = parkingCommand(['restore-startup-all', '--directory', path.join(runtime, 'parked')])
        .then(output => {
          if (epoch !== connectionEpoch) return;
          startupRecovery = JSON.parse(output);
          startupAttempts += 1;
          const retry = startupRecovery.some(item => item.error
            || ['pane-not-empty', 'shell-not-ready', 'shell-has-input',
              'live-waiter-needs-inspection'].includes(item.reason));
          startupRestoreComplete = connected && (!retry || startupAttempts >= 4);
          startupRetryAt = Date.now() + 15000;
          log('startup-restore', { records: startupRecovery });
        }).catch(error => {
          if (epoch === connectionEpoch) {
            startupRecovery = [{ error: reasonLine(error) }];
            startupRetryAt = Date.now() + 15000;
          }
        }).finally(() => { startupPromise = null; save(); schedule(); });
    }
    const childRunning = childRunningPanes(snapshot, bgBusy);
    for (const [terminal, item] of pending) {
      const current = positions.get(terminal);
      if (!current?.above || current.pane.tokens?.session_parked === 'true') {
        pending.delete(terminal);
        continue;
      }
      const pane = current.pane;
      item.pane_id = pane.pane_id;
      if (!sessionValue(pane) && !pane.agent) {
        item.reason = 'waiting-for-session-identity';
        continue;
      }
      if (item.session !== sessionValue(pane)) {
        pending.delete(terminal);
        log('cancelled-session-changed', { terminal });
        continue;
      }
      const action = parkingAction(pane, { childRunning: childRunning.has(pane.pane_id) });
      const fingerprint = JSON.stringify([pane.agent, pane.agent_status, sessionValue(pane),
        pane.tokens?.omp_current_model, pane.tokens?.omp_thinking,
        pane.tokens?.agy_db_state, pane.tokens?.short_model]);
      if (item.fingerprint !== fingerprint) { item.retry_at = 0; item.fingerprint = fingerprint; }
      if (action === 'ignore') {
        pending.delete(terminal);
        continue;
      }
      if (action === 'wait') {
        item.reason = 'waiting-for-task-completion';
        continue;
      }
      if (parkingJobs.has(terminal) || parkingJobs.size >= 2 || item.retry_at > Date.now()) continue;
      const job = (async () => { try {
        const args = ['auto-park', '--pane', pane.pane_id, '--terminal', pane.terminal_id];
        if (sessionValue(pane)) args.push('--session', sessionValue(pane));
        const output = await parkingCommand(args);
        completed += 1;
        if (pending.get(terminal) === item) pending.delete(terminal);
        log('parked', { pane: pane.pane_id, session: item.session, output });
      } catch (error) {
        if (defer(item, error)) log('deferred', { pane: pane.pane_id, reason: item.reason });
      } finally { parkingJobs.delete(terminal); save(); schedule(); } })();
      parkingJobs.set(terminal, job);
    }
    frozen = frozenRecords();
    const wakes = await retentionWaker.reconcile(snapshot);
    if (wakes.length) {
      log('below-retention-wake', { outcomes: wakes });
      snapshot = (await pipe.call('session.snapshot')).snapshot;
    }
    movement.settle(positionMap(snapshot));
    lastError = startupRecovery.some(item => item.error
      || ['shell-has-input', 'shell-not-ready', 'live-waiter-needs-inspection'].includes(item.reason))
      ? 'Some parked sessions need recovery; see startup_recovery' : null;
    save();
  } catch (error) {
    lastError = error.message;
    log('reconcile-error', { message: lastError });
    save();
  } finally {
    running = false;
    if (dirty) { dirty = false; schedule(); }
    // Retry only an explicitly moved, pending session, including a saved draft.
    clearTimeout(retryTimer);
    const recovery = restartRecovery.data.recovery;
    if (pending.size || (connected && (!startupRestoreComplete || recovery || registryFailed || hasAgy || hasBgBusy || hasOrphanLinks))) {
      const retry = Math.min(
        connected && recovery && !restartRecovery.checking
          ? Math.max(500, recovery.links.length ? 2000 : recovery.next - Date.now()) : 15000,
        hasBgBusy || hasAgy || orphanLinks.missing.size ? 3000 : 15000,
        15000,
        ...[...pending.values()]
          .filter(item => !parkingJobs.has(item.terminal_id))
          .map(item => Math.max(1000, (item.retry_at || Date.now() + 15000) - Date.now())),
      );
      retryTimer = setTimeout(schedule, retry);
    }
  }
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(reconcile, 350);
}

stream = pipe.subscribe(baseSubscriptions, {
  reconnectMaxMs: 500,
  onEvent: event => {
    if (['tab_moved', 'tab.moved', 'pane_moved', 'pane.moved'].includes(event.event)) {
      movement.record(event);
      for (const item of pending.values()) {
        if (event.data?.pane?.terminal_id === item.terminal_id
          || movement.positions?.get(item.terminal_id)?.pane.tab_id === event.data?.tab_id) item.retry_at = 0;
      }
    }
    if (event.event) schedule();
  },
  onStatus: (status, detail) => {
    connectionEpoch += 1;
    connected = status === 'connected';
    log('subscription', { status, detail });
    if (connected) {
      connectedAt = new Date().toISOString();
      layoutReadyAt = null;
      startupRestoreComplete = false;
      startupAttempts = 0;
      startupRetryAt = 0;
      schedule();
    }
    save();
  },
});

log('started', { pid: process.pid });
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    stream.close();
    statusStream?.close();
    connected = false;
    statusConnected = false;
    log('stopped');
    save();
    process.exit(0);
  });
}
