import test from 'node:test';
import assert from 'node:assert/strict';
import { readSol121Key } from '../sol-responses.mjs';

test('a slow key read falls back to the last key; a removed account does not', async () => {
  const slow = async () => { throw Object.assign(new Error('timeout'), { killed: true }); };
  const gives = stdout => async () => ({ stdout });
  await assert.rejects(readSol121Key(undefined, slow), { code: 'SOL121_CREDENTIAL_UNAVAILABLE' });
  assert.equal(await readSol121Key(undefined, gives('sk-test-only-1234\n')), 'sk-test-only-1234');
  assert.equal(await readSol121Key(undefined, slow), 'sk-test-only-1234');
  await assert.rejects(readSol121Key(undefined, gives('\n')), { code: 'SOL121_CREDENTIAL_UNAVAILABLE' });
  await assert.rejects(readSol121Key(undefined, slow), { code: 'SOL121_CREDENTIAL_UNAVAILABLE' });
});
