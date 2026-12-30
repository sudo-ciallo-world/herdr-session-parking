import { cacheEmptyWakes } from './wake-cache.mjs';
import { statusRelay } from './status-relay.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';
import { reconcileLayout } from './sidebar-layout.mjs';
import { WaitingRoom } from './waiting-room.mjs';
import { agentKind, parkingAction, sessionValue, errorLabel } from './parking-policy.mjs';
import { backgroundBusyPanes } from './background-tasks.mjs';
import { AgyReporter } from './agy-state.mjs';
import { AgyEvents } from './agy-events.mjs';
import { childRunningPanes, descendantTabs, families, identities, orphanedChildTabs, OrphanLinks, rebindParentLinks, spawnSource } from './spawn-links.mjs';
import { MovementState } from './movement-state.mjs';
import { CodexBackground, requestedMove, tail, transition, interruptedHandoff } from './session-transition.mjs';
import { createHash } from 'node:crypto';
import { RetentionWaker } from './retention-wake.mjs';
import { ExitFollow, wakeParked } from './exit-follow.mjs';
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
// Isolated recovery fixtures must never launch real agents.
const waiting = process.env.HERDR_PARKING_RUNTIME ? null
  : new WaitingRoom({ notify: schedule, log, saved: saved.waiting });
let waitingCheckMs;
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

// User rule 2026-11-30: pressing Enter on a parked session above the line wakes it in place;
// it should then drop below the line right away instead of waiting until it starts working.
// One-shot per wake: only journals touched in the last 10 minutes are read (mtime filter).
const wakePromoted = new Set();
const recentWakes = cacheEmptyWakes(path.join(runtime, 'parked'), scanRecentWakes);
function scanRecentWakes(invalidate) {
  const directory = path.join(runtime, 'parked');
  const wakes = new Map();
  if (!fs.existsSync(directory)) return wakes;
  const cutoff = Date.now() - 600_000;
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(directory, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) continue;
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (record.status !== 'awake' || !record.resumed_at || Date.parse(record.resumed_at) < cutoff) continue;
      const key = `${record.pane?.terminal_id}:${record.resumed_at}`;
      if (record.pane?.terminal_id && !wakePromoted.has(key)) wakes.set(record.pane.terminal_id, key);
    } catch { invalidate(); /* retry next pass */ }
  }
  return wakes;
}

function log(event, detail = {}) {
  appendLog(logPath, event, detail);
}

function hold(item, pane, reason, label) {
  if (item.reason !== reason || item.label !== label) {
    log('deferred', { pane: pane.pane_id, terminal: pane.terminal_id, agent: agentKind(pane), reason });
  }
  item.reason = reason;
  item.label = label;
}

function save() {
  const state = {
    pid: process.pid, connected, status_connected: statusConnected, status_relay: relay?.stats,
    updated_at: new Date().toISOString(),
    separator_terminal: separatorTerminal, parked_by_watcher: completed,
    pending: [...pending.values()], last_error: lastError, stats: pipe.stats,
    sidebar_layout: sidebarLayout,
    waiting, waiting_check_ms: waitingCheckMs, agy_check_ms: agyCheckMs,
    frozen,
    retention_workspaces: retentionWorkspaces,
    startup_recovery: startupRecovery,
    exit_follow: exitFollow.toJSON(),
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
let agyCheckMs = 0;
const agyEvents = new AgyEvents(runtime, process.env.HERDR_SOCKET_PATH, log);
const agyReporter = new AgyReporter(undefined, agyEvents);
agyEvents.watch(agyReporter.reader.root, schedule);
const codexBackground = new CodexBackground();
const screenKey = async pane => createHash('sha256').update(await tail(pipe, pane)).digest('hex');
const orphanLinks = new OrphanLinks();
const exitFollow = new ExitFollow(saved.exit_follow);
// Only this watcher's acknowledged per-pane stream can be shared. Isolated
// recovery tests never advertise a production channel.
const relay = process.env.HERDR_PARKING_RUNTIME ? undefined :
  statusRelay(pipePath(process.env.HERDR_SOCKET_PATH), { warn: reason => log('relay-warning', { reason }) });
let subscribedIds = [];

function subscriptions(snapshot) {
  const extra = snapshot.panes.map(pane => pane.pane_id).sort().map(pane_id => ({
    type: 'pane.agent_status_changed', pane_id,
  }));
  const key = JSON.stringify(extra);
  if (key === subscriptionKey) return;
  subscriptionKey = key;
  subscribedIds = extra.map(item => item.pane_id);
  if (statusStream) {
    statusStream.setSubscriptions(extra);
  } else {
    // Keep drag events connected while the per-pane status subscriptions change.
    statusStream = pipe.subscribe(extra, {
      reconnectMaxMs: 500,
      onEvent: event => {
        // Only a changed snapshot can release a wait. Metadata writes also emit status events.
        schedule();
        const id = event.data?.pane_id ?? event.data?.pane?.pane_id;
        if (id) relay?.notify(id, event);
        else relay?.set([]);
      },
      onStatus: (status, detail) => {
        statusConnected = status === 'connected';
        relay?.set(statusConnected ? subscribedIds : []);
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
    child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(reasonLine(output))));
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
  let hasWaiting = false;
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
    const agyStart = performance.now();
    const agyStates = await agyReporter.reconcile(pipe, snapshot);
    agyCheckMs = Math.round((performance.now() - agyStart) * 100) / 100;
    if (agyReporter.updated) snapshot = (await pipe.call('session.snapshot')).snapshot;
    const bgBusy = backgroundBusyPanes(snapshot, { agyStates });
    await codexBackground.observe(pipe, snapshot, bgBusy);
    hasBgBusy = bgBusy.size > 0;
    retentionWorkspaces = [...retentionMarkers(
      snapshot, separatorTerminal, primaryWorkspace).keys()];
    retentionWaker.workspace = primaryWorkspace;
    let positions = positionMap(snapshot);
    for (const [terminal, item] of pending) {
      if (positions.has(terminal)) continue;
      const restored = item.session && [...positions.values()].find(({ pane }) =>
        pane.pane_id === item.pane_id && item.session === sessionValue(pane));
      pending.delete(terminal);
      if (restored) {
        item.terminal_id = restored.pane.terminal_id;
        pending.set(item.terminal_id, item);
      }
    }
    frozen = frozenRecords();
    for (const record of frozen) {
      const current = positions.get(record.terminal_id);
      if (current) {
        const output = await parkingCommand(['thaw', '--state', record.state_path]);
        log('legacy-freeze-recovered', { terminal: record.terminal_id, output });
        snapshot = (await pipe.call('session.snapshot')).snapshot;
        positions = positionMap(snapshot);
      }
    }
    const observedPositions = positions;
    if (movement.positions) {
      for (const [terminal, current] of positions) {
        const old = movement.before(terminal, current);
        if (requestedMove(old, current, moves) && !pending.has(terminal)
            && parkingAction(current.pane) !== 'ignore') {
          movement.crossings.delete(terminal);
          pending.set(terminal, {
            terminal_id: terminal, pane_id: current.pane.pane_id,
            session: sessionValue(current.pane), requested_at: new Date().toISOString(),
          });
          log('crossed-above', { pane: current.pane.pane_id, terminal,
            agent: agentKind(current.pane), session: sessionValue(current.pane),
            state: current.pane.agent_status });
        }
      }
    }
    if (moves.length) save();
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
      const orphaned = orphanedChildTabs(familyMemory.map, snapshot);
      for (const tab of orphaned) {
        try {
          await pipe.call('tab.close', { tab_id: tab });
          log('child-closed-with-parent', { tab, parent: familyMemory.map.get(tab)?.parentTab });
        } catch (error) { log('child-close-failed', { tab, message: reasonLine(error) }); }
      }
      if (orphaned.length) snapshot = (await pipe.call('session.snapshot')).snapshot;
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
    const handoffs = new Map();
    for (const [terminal, item] of pending) {
      const pane = positions.get(terminal)?.pane;
      if (!pane || pane.agent || !item.session || path.basename(item.session) !== item.session) continue;
      const journal = path.join(runtime, 'parked', `${item.session}.json`);
      if (fs.existsSync(journal) && interruptedHandoff(item, pane, JSON.parse(fs.readFileSync(journal, 'utf8'))))
        handoffs.set(terminal, journal);
    }
    // User rule 2026-12-05: parent /exit parks its children; parent resume wakes them.
    {
      const handingOff = new Set([...parkingJobs.keys(), ...handoffs.keys()]);
      const follow = exitFollow.observe(snapshot, connectionEpoch, allowFamilyCleanup, Date.now(), handingOff);
      for (const item of follow.exitedNow) log('parent-exited', item);
      for (const session of follow.resumed) log('parent-resumed', { session });
      for (const params of follow.tokens) await pipe.call('pane.report_metadata', params);
      if (follow.tokens.length) snapshot = (await pipe.call('session.snapshot')).snapshot;
      for (const { pane, parent } of follow.park) {
        const terminal = pane.terminal_id;
        if (parkingJobs.has(terminal) || parkingJobs.size >= 2) continue;
        const action = parkingAction(pane, { childRunning: childRunningPanes(snapshot, bgBusy).has(pane.pane_id)
          || bgBusy.has(pane.pane_id) });
        if (action !== 'park') continue;
        const job = (async () => { try {
          const args = ['auto-park', '--anywhere', '--pane', pane.pane_id, '--terminal', terminal];
          if (sessionValue(pane)) args.push('--session', sessionValue(pane));
          const output = await parkingCommand(args);
          exitFollow.recordParked(pane, parent);
          log('child-parked-with-exited-parent', { pane: pane.pane_id, parent, output });
        } catch (error) {
          log('child-exit-park-deferred', { pane: pane.pane_id, parent, reason: reasonLine(error) });
        } finally { parkingJobs.delete(terminal); save(); schedule(); } })();
        parkingJobs.set(terminal, job);
      }
      for (const { pane, record } of follow.wake) {
        try {
          const status = await wakeParked(pipe, runtime, pane);
          log('child-woken-with-parent', { pane: pane.pane_id, parent: record.parent, status });
          if (status === 'requested') exitFollow.forget(pane.terminal_id);
          else if (status === 'prompt-has-input') exitFollow.deferWake(pane.terminal_id);
          else exitFollow.forget(pane.terminal_id);
        } catch (error) {
          exitFollow.deferWake(pane.terminal_id);
          log('child-wake-failed', { pane: pane.pane_id, message: reasonLine(error) });
        }
      }
      if (follow.wake.length) snapshot = (await pipe.call('session.snapshot')).snapshot;
    }
    if (familyMemory.epoch === connectionEpoch) {
      let rebound = false;
      for (const item of rebindParentLinks(familyMemory.map, snapshot)) {
        const live = snapshot.panes.find(p => p.pane_id === item.pane_id);
        if (!live || live.terminal_id !== item.terminal_id || live.tokens?.spawned_by !== item.old_parent) continue;
        try {
          await pipe.call('pane.report_metadata', {
            pane_id: live.pane_id, source: spawnSource, tokens: { spawned_by: item.parent },
          });
          log('spawn-link-rebound', {
            pane: live.pane_id, old_parent: item.old_parent, parent: item.parent, parent_tab: item.parent_tab,
          });
          rebound = true;
        } catch (error) {
          log('spawn-link-rebind-failed', { pane: live.pane_id, message: reasonLine(error) });
        }
      }
      if (rebound) {
        snapshot = (await pipe.call('session.snapshot')).snapshot;
        familyMemory = { epoch: connectionEpoch, map: families(snapshot) };
      }
    }
    hasOrphanLinks = snapshot.panes.some(p => p.tokens?.spawned_by) || exitFollow.busy;
    for (const stale of orphanLinks.observe(snapshot, connectionEpoch, allowFamilyCleanup)) {
      const fresh = (await pipe.call('session.snapshot')).snapshot;
      const live = fresh.panes.find(p => p.pane_id === stale.pane_id);
      const parent = stale.tokens.spawned_by;
      if (!connected || orphanLinks.epoch !== connectionEpoch
        || live?.terminal_id !== stale.terminal_id || live.tokens?.spawned_by !== parent
        || fresh.panes.some(p => identities(p).includes(parent))) continue;
      await pipe.call('pane.report_metadata', { pane_id: live.pane_id, source: spawnSource, tokens: { spawned_by: null } });
      log('orphan-link-cleared', { pane: live.pane_id, parent });
      snapshot = (await pipe.call('session.snapshot')).snapshot;
    }
    subscriptions(snapshot);
    const inPlaceWakes = recentWakes();
    let waitingTabs = [];
    if (waiting && primaryWorkspace && connected) {
      hasWaiting = true;
      const checkStarted = performance.now();
      try {
        const room = await waiting.reconcile(pipe, snapshot, {
          workspace: primaryWorkspace, excluded: pending, busy: bgBusy,
          allowStart: startupRestoreComplete && !registryFailed && !restartRecovery.data.recovery,
        });
        snapshot = room.snapshot;
        waitingTabs = room.tabs;
      } catch (error) {
        log('waiting-error', { message: reasonLine(error) });
        snapshot = (await pipe.call('session.snapshot')).snapshot;
        waitingTabs = Object.values(waiting.slots).flat().map(slot => snapshot.panes
          .find(p => p.terminal_id === slot.terminal && p.agent_status === 'idle')?.tab_id).filter(Boolean);
      } finally {
        waitingCheckMs = Math.round((performance.now() - checkStarted) * 10) / 10;
      }
    }
    const layout = await reconcileLayout(
      pipe, snapshot, separatorTerminal, primaryWorkspace,
      { retainedTerminals: new Set(pending.keys()), bgBusy, promoteTerminals: new Set(inPlaceWakes.keys()), waitingTabs });
    snapshot = layout.snapshot;
    // Children only reach the retained side once the layout moved them under their parent.
    positions = positionMap(snapshot);
    for (const [terminal, key] of inPlaceWakes) {
      const current = positions.get(terminal);
      if (current && !current.above && !String(current.pane.agent ?? '').startsWith('parked-')) {
        wakePromoted.add(key);
        log('woken-moved-below', { pane: current.pane.pane_id, terminal });
      }
    }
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
    const childRunning = childRunningPanes(snapshot, bgBusy, false);
    for (const [terminal, item] of pending) {
      const current = positions.get(terminal);
      if (!current?.above || current.pane.tokens?.session_parked === 'true') {
        pending.delete(terminal);
        if (!current?.above) log('parking-cancelled', { pane: item.pane_id, terminal,
          reason: current ? 'below-retention' : 'terminal-missing' });
        continue;
      }
      const pane = current.pane;
      item.pane_id = pane.pane_id;
      if (parkingJobs.has(terminal)) continue;
      const session = sessionValue(pane);
      if ((!session && item.session) || (!session && !pane.agent)) {
        const journal = handoffs.get(terminal);
        if (!pane.agent && journal) {
          if (startupPromise || parkingJobs.size >= 2 || item.retry_at > Date.now()) continue;
          const before = await screenKey(pane);
          item.retry_at = Date.now() + 3000;
          if (before === item.shellKey) continue;
          const job = (async () => {
            try {
              const result = JSON.parse(await parkingCommand(['restore-startup', '--state', journal]));
              if (!result.restored && result.reason !== 'already-parked') {
                if (result.reason === 'shell-has-input') item.shellKey = before;
                hold(item, pane, result.reason, result.reason === 'shell-has-input'
                  ? '待休眠：PowerShell 有输入' : '待休眠：等原终端就绪');
                return;
              }
              if (pending.get(terminal) === item) pending.delete(terminal);
              log('handoff-recovered', { pane: pane.pane_id, terminal, session: item.session });
            } catch (error) {
              if (defer(item, error)) log('handoff-deferred', { terminal, reason: item.reason });
              item.label = errorLabel(item.reason);
            } finally { parkingJobs.delete(terminal); save(); schedule(); }
          })();
          parkingJobs.set(terminal, job);
          continue;
        }
        // 2026-11-30：会话程序已经退出、窗格里只剩 PowerShell 时，没有东西可休眠；
        // 会话已在别的窗格续上就立刻撤销，否则等 10 分钟（防止刚启动还没识别）再撤销，不再永远挂「等会话识别」。
        if (!agentKind(pane)) {
          item.no_agent_since ||= Date.now();
          const elsewhere = item.session && snapshot.panes.some(other =>
            other.terminal_id !== terminal && sessionValue(other) === item.session);
          if (elsewhere || Date.now() - item.no_agent_since > 10 * 60 * 1000) {
            pending.delete(terminal);
            log('parking-cancelled', { pane: pane.pane_id, terminal,
              reason: elsewhere ? 'session-running-elsewhere' : 'agent-exited' });
            continue;
          }
        } else delete item.no_agent_since;
        hold(item, pane, 'waiting-for-session-identity', '待休眠：等会话识别');
        continue;
      }
      if (item.session && item.session !== session) {
        pending.delete(terminal);
        log('cancelled-session-changed', { pane: pane.pane_id, terminal, agent: agentKind(pane) });
        continue;
      }
      if (!item.session && session) item.session = session;
      const child = childRunning.has(pane.pane_id);
      const background = bgBusy.has(pane.pane_id);
      const { action, command, reason } = transition(item, pane, child, background);
      if (action === 'ignore') {
        pending.delete(terminal);
        log('parking-cancelled', { pane: pane.pane_id, terminal, reason: 'agent-no-longer-eligible' });
        continue;
      }
      if (action === 'wait') {
        hold(item, pane, ...reason);
        continue;
      }
      if (parkingJobs.size >= 2 || action === 'defer') continue;
      const before = await screenKey(pane);
      if (before === item.screenKey) { item.retry_at = Date.now() + 3000; continue; }
      delete item.screenKey;
      const job = (async () => { try {
        const args = [command, '--pane', pane.pane_id, '--terminal', pane.terminal_id];
        if (sessionValue(pane)) args.push('--session', sessionValue(pane));
        const output = await parkingCommand(args);
        completed += 1;
        if (pending.get(terminal) === item) pending.delete(terminal);
        log('parked', { pane: pane.pane_id, session: item.session, output });
      } catch (error) {
        const changed = defer(item, error);
        if (/draft|composer|attachment/i.test(item.reason)) {
          item.screenKey = before;
          item.retry_at = Date.now() + 3000;
        } else if (background && /background shells/i.test(item.reason)) {
          item.retry_at = Date.now() + 300000;
        }
        if (changed) log('deferred', { pane: pane.pane_id, terminal, agent: agentKind(pane),
          reason: item.reason, attempt: item.failures });
        item.label = errorLabel(item.reason);
      } finally { parkingJobs.delete(terminal); save(); schedule(); } })();
      parkingJobs.set(terminal, job);
    }
    for (const pane of snapshot.panes) {
      const label = pending.get(pane.terminal_id)?.label ?? null;
      if (label === (pane.tokens?.parking_hold ?? null)) continue;
      const params = { pane_id: pane.pane_id, source: 'custom:parking-hold',
        tokens: { parking_hold: label } };
      if (label) params.state_labels = Object.fromEntries(
        ['idle', 'done', 'working', 'blocked', 'unknown'].map(state => [state, label]));
      else params.clear_state_labels = true;
      await pipe.call('pane.report_metadata', params);
    }
    frozen = frozenRecords();
    const wakes = await retentionWaker.reconcile(snapshot);
    if (wakes.length) {
      log('below-retention-wake', { outcomes: wakes });
      snapshot = (await pipe.call('session.snapshot')).snapshot;
    }
    // Only the pre-layout snapshot was compared with this batch of movement
    // events. Never commit an unexamined post-layout snapshot as the baseline.
    movement.settle(observedPositions);
    lastError = startupRecovery.some(item => item.error
      || ['shell-has-input', 'shell-not-ready', 'live-waiter-needs-inspection'].includes(item.reason))
      ? 'Some parked sessions need recovery; see startup_recovery' : null;
    save();
  } catch (error) {
    movement.events.unshift(...moves);
    lastError = error.message;
    log('reconcile-error', { message: lastError });
    save();
  } finally {
    running = false;
    if (dirty) { dirty = false; schedule(); }
    // Retry only an explicitly moved, pending session, including a saved draft.
    clearTimeout(retryTimer);
    const recovery = restartRecovery.data.recovery;
    if (pending.size || (connected && (!startupRestoreComplete || recovery || registryFailed || hasAgy || hasBgBusy || hasOrphanLinks || hasWaiting))) {
      const retry = Math.min(
        connected && recovery && !restartRecovery.checking
          ? Math.max(500, recovery.links.length ? 2000 : recovery.next - Date.now()) : 15000,
        hasBgBusy || hasAgy || hasWaiting || orphanLinks.missing.size ? 3000 : 15000,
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
  if (!timer) timer = setTimeout(() => { timer = undefined; reconcile(); }, 350);
}

stream = pipe.subscribe(baseSubscriptions, {
  reconnectMaxMs: 500,
  onEvent: event => {
    if (['tab_moved', 'tab.moved', 'pane_moved', 'pane.moved'].includes(event.event)) {
      movement.record(event);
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
    relay?.close();
    statusStream?.close();
    connected = false;
    statusConnected = false;
    log('stopped');
    save();
    process.exit(0);
  });
}
