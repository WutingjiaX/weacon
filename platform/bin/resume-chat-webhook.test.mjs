import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const route = fs.readFileSync(path.join(platformRoot, 'app/api/webhook/resume-chat/route.ts'), 'utf8');

test('resume-chat webhook logs JSON input without taking action', () => {
  assert.match(route, /recordWebhookAudit\('resume-chat'/);
  assert.match(route, /return respond\(\{ ok: true \}, 200, payload\)/);
  assert.match(route, /MAX_WEBHOOK_BYTES = 64 \* 1024/);
});

test('resume-chat webhook does not implement challenge handling', () => {
  assert.doesNotMatch(route, /challenge/);
  assert.doesNotMatch(route, /Object\.hasOwn/);
});
