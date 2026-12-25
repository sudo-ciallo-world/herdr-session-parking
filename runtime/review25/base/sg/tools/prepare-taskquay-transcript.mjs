import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const [running, compiled, output] = process.argv.slice(2);
const existing = readFileSync(running, 'utf8'), candidate = readFileSync(compiled, 'utf8');
const identity = /function identity\(pane\) \{[\s\S]*?\n\}(?=\nconst replySchema)/g;
const [active] = existing.match(identity) ?? [];
const [next] = candidate.match(identity) ?? [];
assert.ok(active && next && next.includes('transcriptSessionId') && !active.includes('transcriptSessionId'));
const field = next.match(/,\s*\.\.\.\(agent === "agy" && uuid\.test[\s\S]*?\{\}\) \};$/m)?.[0];
assert.ok(field, 'transcript identity field not found');
const restored = active.replace(/("unreported") \};(?=\r?\n\})/, `$1${field}`);
assert.notEqual(restored, active);
writeFileSync(output, candidate.replace(next, restored), { flag: 'wx' });
