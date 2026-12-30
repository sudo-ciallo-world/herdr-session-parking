// Existing readers get ID-only invalidations. Only the local, authenticated
// Termote adapter can upgrade to the original Herdr status events. No RPCs.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export function relayFile(endpoint, local) {
  const hash = createHash('sha256').update(endpoint.toLowerCase()).digest('hex').slice(0, 24);
  return path.join(local, 'HerdrSessionParking', `status-${hash}.json`);
}

export function statusRelay(endpoint, { local = process.env.LOCALAPPDATA, warn = () => {} } = {}) {
  if (process.platform !== 'win32' || !local || !endpoint) return;
  const descriptor = relayFile(endpoint, local);
  const id = randomUUID();
  const temporary = descriptor + `.${id}.tmp`;
  const name = '\\\\.\\pipe\\herdr-status-v1-' + id;
  const peers = new Set();
  let key;
  if (process.env.HERDR_STATUS_PIPE_KEY === 'stdin') {
    delete process.env.HERDR_STATUS_PIPE_KEY;
    try {
      const input = fs.readFileSync(0);
      if (input.length === 32) key = input;
    } catch { warn('status-upgrade-unavailable'); }
  }
  const upgraded = new Set();
  let ids = new Set();
  let hello = '';
  let pulse;
  let closed = false;
  const stats = { ready: false, clients: 0, subscriptions: 0, notices: 0, delivered: 0, adapters: 0, forwarded: 0 };
  function broadcast(line, original) {
    for (const peer of peers) {
      // A stalled reader must never stall parking or cause an unbounded queue.
      if (peer.destroyed || !peer.writable || peer.writableLength > 16384) { peer.destroy(); continue; }
      if (upgraded.has(peer) && line !== '\n') {
        if (!original) { peer.destroy(); continue; }
        try { peer.write(original); stats.forwarded++; } catch { peer.destroy(); }
      } else {
        try { peer.write(line); } catch { peer.destroy(); }
      }
    }
  }
  const server = net.createServer(peer => {
    peer.on('error', () => peer.destroy());
    if (closed || !hello || peers.size >= 8) { peer.destroy(); return; }
    peers.add(peer);
    stats.clients = peers.size;
    let auth = Buffer.alloc(0);
    peer.on('data', chunk => {
      if (!key || upgraded.has(peer) || auth.length + chunk.length > 32) return peer.destroy();
      auth = Buffer.concat([auth, chunk]);
      if (auth.length !== 32) return;
      if (!timingSafeEqual(auth, key) || !hello || peer.destroyed) return peer.destroy();
      auth.fill(0);
      upgraded.add(peer);
      stats.adapters = upgraded.size;
      peer.write(JSON.stringify({ v: 2, panes: [...ids] }) + '\n');
    });
    peer.on('close', () => {
      peers.delete(peer);
      upgraded.delete(peer);
      stats.adapters = upgraded.size;
      stats.clients = peers.size;
      if (!peers.size) { clearInterval(pulse); pulse = undefined; }
    });
    if (!pulse) {
      pulse = setInterval(() => broadcast('\n'), 2000);
      pulse.unref();
    }
    peer.write(hello);
  });
  server.on('error', error => warn(error.code || 'listen'));
  server.listen(name, () => {
    if (closed) return;
    try {
      fs.mkdirSync(path.dirname(descriptor), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify({ id, pid: process.pid }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, descriptor);
    } catch (error) {
      warn(error.code || 'descriptor');
      try { fs.unlinkSync(temporary); } catch {}
      server.close();
    }
  });
  server.unref();
  return {
    stats,
    set(panes) {
      ids = new Set(panes);
      stats.ready = ids.size > 0;
      stats.subscriptions = ids.size;
      hello = ids.size ? JSON.stringify({ v: 1, panes: [...ids] }) + '\n' : '';
      // Disconnect on any gap or change in coverage. Consumers immediately
      // invalidate and go back to Herdr until they see another complete ACK.
      for (const p of peers) p.destroy();
    },
    notify(pane, event) {
      if (!ids.has(pane)) return;
      stats.notices++;
      if (!peers.size) return;
      const original = upgraded.size && event?.event === 'pane.agent_status_changed' && event.data?.pane_id === pane
        ? JSON.stringify(event) + '\n' : null;
      broadcast(JSON.stringify({ pane }) + '\n', original);
      stats.delivered++;
    },
    close() {
      closed = true;
      clearInterval(pulse);
      for (const p of peers) p.destroy();
      server.close();
      try {
        if (JSON.parse(fs.readFileSync(descriptor, 'utf8')).id === id) fs.unlinkSync(descriptor);
      } catch {}
    },
  };
}
