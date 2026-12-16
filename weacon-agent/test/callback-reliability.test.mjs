import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/callback.ts'),
  'utf8',
);

test('outbox reserves event ids before delivery-chain enqueue', () => {
  assert.match(source, /if \(queued\.has\(eventId\)\) return Promise\.resolve\(false\)/);
  assert.match(source, /queued\.add\(eventId\)/);
  assert.match(source, /finally\(\(\) => queued\.delete\(eventId\)\)/);
});

test('outbox flush is single-flight and reports response bodies', () => {
  assert.match(source, /if \(flushPromise\) return flushPromise/);
  assert.match(source, /await response\.text\(\)/);
});

test('agent notifications expire after ten minutes without weakening durable action callbacks', () => {
  assert.match(source, /AGENT_NOTIFY_RETENTION_MS = 10 \* 60 \* 1000/);
  assert.match(source, /actionType === 'agent-notify' \? AGENT_NOTIFY_RETENTION_MS : OUTBOX_RETENTION_MS/);
  assert.match(source, /envelope\.body\.createdAt \?\?= envelope\.createdAt/);
  assert.match(source, /if \(envelopeExpired\(envelope\)\)[\s\S]*expired callback/);
});
