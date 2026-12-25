import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendLog, defer, reasonLine } from './watcher-support.mjs';

test('same refusal backs off to 60s and only a changed reason logs', () => {
  const item = {};
  assert.equal(defer(item, new Error('Traceback\nRuntimeError: draft'), 0), true);
  assert.equal(item.reason, 'draft');
  assert.equal(item.retry_at, 1000);
  for (let i = 0; i < 20; i++) assert.equal(defer(item, 'draft', 0), false);
  assert.equal(item.retry_at, 60000);
  assert.equal(defer(item, 'changed session', 0), true);
  assert.equal(item.retry_at, 1000);
  assert.equal(reasonLine('Traceback\nFileNotFoundError: missing history'), 'missing history');
});

test('two alternating refusals still back off', () => {
  const item = {};
  for (let i = 0; i < 12; i++) defer(item, i % 2 ? 'border missing' : 'shells still running', 0);
  assert.equal(item.retry_at, 60000);
});

test('log retention is bounded to five files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parking-log-test-'));
  try {
    const file = path.join(dir, 'watcher.log');
    for (let i = 0; i < 100; i++) appendLog(file, 'test', { i }, 200);
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 5);
    assert.ok(files.reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0) <= 1000);
  } finally { fs.rmSync(dir, { recursive: true }); }
});
