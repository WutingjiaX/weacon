import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const callbackSource = fs.readFileSync(path.join(root, 'src/callback.ts'), 'utf8');
const tasksSource = fs.readFileSync(path.join(root, 'src/actions/tasks.ts'), 'utf8');

test('hook output uses the non-durable callback transport', () => {
  const ephemeral = callbackSource.slice(callbackSource.indexOf('export async function sendEphemeralCallback'));
  assert.doesNotMatch(ephemeral, /writeEnvelope|logStage/);
  assert.match(tasksSource, /sendEphemeralCallback\(weaconUrl/);
  assert.doesNotMatch(tasksSource, /report\('setup-step-output'/);
});

test('hook completion waits for only the latest bounded output request', () => {
  assert.match(tasksSource, /let lastOutputReport = Promise\.resolve\(false\)/);
  assert.match(tasksSource, /await lastOutputReport/);
  assert.doesNotMatch(tasksSource, /outputReports = outputReports\.then/);
});
