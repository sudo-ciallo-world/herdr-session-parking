import fs from 'node:fs';
import path from 'node:path';
import { positionMap } from './retention-layout.mjs';
import { childPanes } from './spawn-links.mjs';

async function sendParkedEnter(pipe, paneId, terminalId, agent) {
  const got = await pipe.call('pane.get', { pane_id: paneId });
  const pane = got.pane ?? got;
  if (pane.terminal_id !== terminalId || pane.agent !== agent) throw new Error('parked target changed');
  await pipe.call('pane.send_keys', { pane_id: paneId, keys: ['enter'] });
}

export class RetentionWaker {
  constructor({ pipe, runtime, separator, workspace, send = sendParkedEnter }) {
    Object.assign(this, { pipe, runtime, separator, workspace, send });
    this.file = path.join(runtime, 'retention-wakes.json');
    this.attempts = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  async reconcile(snapshot) {
    const outcomes = [];
    // Spawned children sit wherever their parent is; that position is not a wake request.
    const children = childPanes(snapshot);
    for (const { pane, below } of positionMap(snapshot, this.separator, this.workspace).values()) {
      if (!below || !/^parked-(codex|claude|omp|agy)$/.test(pane.agent ?? '')) continue;
      if (children.has(pane.pane_id)) continue;
      const session = pane.tokens?.parked_session_id;
      if (!session || path.basename(session) !== session) continue;
      const journal = path.join(this.runtime, 'parked', `${session}.json`);
      const record = JSON.parse(fs.readFileSync(journal, 'utf8'));
      if (record.status !== 'parked' || record.pane.terminal_id !== pane.terminal_id) continue;
      const generation = `${pane.terminal_id}:${record.waiter.pid}:${record.parked_at}`;
      if (this.attempts[generation]) continue;
      // Refresh position immediately before the only Enter for this waiter.
      const fresh = (await this.pipe.call('session.snapshot')).snapshot;
      const current = positionMap(fresh, this.separator, this.workspace).get(pane.terminal_id);
      if (!current?.below || current.pane.agent !== pane.agent) continue;
      const latest = JSON.parse(fs.readFileSync(journal, 'utf8'));
      if (latest.status !== 'parked' || latest.waiter.pid !== record.waiter.pid
          || latest.parked_at !== record.parked_at) continue;
      const read = await this.pipe.call('pane.read', {
        pane_id: current.pane.pane_id, source: 'recent', lines: 1000, format: 'text', strip_ansi: true,
      });
      const screen = typeof read === 'string' ? read : (read.read ?? read).text ?? '';
      const clean = screen.replace(/(?:\^\[\[|\x1b\[)(?:[IO]|48(?:;[0-9]+){4}t)/g, '');
      // Never submit text someone has typed into the parked prompt.
      if (clean.trimEnd().split(/\r?\n/).at(-1)?.trim() !== '>') {
        outcomes.push({ pane: current.pane.pane_id, status: 'prompt-has-input' });
        continue;
      }
      this.attempts[generation] = { pane: current.pane.pane_id, status: 'requested', at: new Date().toISOString() };
      const save = () => {
        fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.attempts, null, 2));
        fs.renameSync(`${this.file}.tmp`, this.file);
      };
      save();
      try {
        await this.send(this.pipe, current.pane.pane_id, pane.terminal_id, pane.agent);
      } catch (error) {
        this.attempts[generation].status = 'unconfirmed';
        this.attempts[generation].error = error.message;
        save();
        throw error;
      }
      outcomes.push(this.attempts[generation]);
    }
    return outcomes;
  }
}
