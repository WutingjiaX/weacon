import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const route = fs.readFileSync(path.join(platformRoot, 'app/meego-webhook/route.ts'), 'utf8');
const middleware = fs.readFileSync(path.join(platformRoot, 'proxy.ts'), 'utf8');

test('Meego webhook is a public observation-only endpoint', () => {
  assert.match(middleware, /pathname === ['"]\/meego-webhook['"]/);
  assert.match(route, /export async function POST/);
  assert.match(route, /MAX_WEBHOOK_BYTES = 1024 \* 1024/);
  assert.match(route, /JSON\.parse\(rawBody\)/);
  assert.doesNotMatch(route, /console\.info/);
  assert.match(route, /void recordWebhookAudit\('meego-webhook'/);
  assert.match(route, /respond\(\{ ok: true, receivedAt, \.\.\.summary \}, 200, payload\)/);
});

test('Meego webhook exposes status-transition discovery fields without applying business logic', () => {
  for (const field of [
    'event_type',
    'idempotent_key',
    'project_key',
    'flow_type',
    'transition_info',
    'transition_id',
    'work_item_info',
  ]) {
    assert.match(route, new RegExp(field));
  }
  assert.doesNotMatch(route, /updateRequirement|createTask|dispatchAction|fetch\(/);
});
