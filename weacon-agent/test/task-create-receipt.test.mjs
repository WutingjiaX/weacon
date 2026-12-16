import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { admitTaskCreation, reconcileTaskCreation, recordTaskCreationStage, taskCreateReceiptPath } from '../dist/actions/task-create-receipt.js';

test('task creation reconciliation fences a missing attempt before a different attempt can start', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'weacon-create-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = taskCreateReceiptPath(dir, 'original');
  const retry = taskCreateReceiptPath(dir, 'retry');
  assert.equal(reconcileTaskCreation(first, false).state, 'unreceived');
  assert.equal(admitTaskCreation(first), 'fenced');
  assert.equal(admitTaskCreation(retry), 'new');
  assert.equal(admitTaskCreation(retry), 'accepted');
  assert.equal(reconcileTaskCreation(retry, true).state, 'running');
  assert.equal(reconcileTaskCreation(retry, false).state, 'interrupted');
  recordTaskCreationStage(retry, 'worktree-done', { setupBlocking: true, setupSteps: 1 });
  recordTaskCreationStage(retry, 'setup-blocking-done', {});
  recordTaskCreationStage(retry, 'done', { setupStatus: 'succeeded' });
  const receipt = reconcileTaskCreation(retry, false);
  assert.equal(receipt.state, 'terminal');
  assert.equal(receipt.worktree.payload.setupBlocking, true);
  assert.equal(receipt.blocking.stage, 'setup-blocking-done');
  assert.equal(receipt.terminal.payload.setupStatus, 'succeeded');
});
