import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.mjs';
import { legacyModels } from '../legacy-models.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';

const store = new Store(process.argv[2]);
const base = await legacyModels(fileURLToPath(new URL('../.candidate-extension/', import.meta.url)), () => ({}), store);
const apply = store.apply.bind(store);
store.apply = (ops, options = {}) => apply(ops, options.groupId?.startsWith('quick:') ? {
  ...options, beforeCommit() {
    writeSync(1, 'inside-quick-transaction\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
} : options);
const jobs = makeAIJobs({ store, provider: { ...base, model: () => 'test-only',
  run: async (_purpose, ctx) => ({ projected: true, ops: [
    { entity: 'nodes', id: ctx.root, data: { ...ctx.nodes[0].data, summary: '不得留下的半写入' } },
  ], taskPriority: { importance_tier: 'medium', urgency_tier: 'low', goal_channel: 'side', decision: 'keep',
    reason: '对话明确要求核查真实买方并报价。' } }),
} });
await jobs.ensureFresh('root', 'crash-test');
