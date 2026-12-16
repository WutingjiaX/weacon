import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}
const { createBackgroundLogQueue } = load('module/diagnostics/background-logs.ts');
const logData = load('module/diagnostics/log-data.ts');
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('diagnostics defer execution and bound backlog while storage hangs, then recover from failure', async () => {
  const queue = createBackgroundLogQueue(2);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = [];
  queue.enqueue(async () => { seen.push(1); await gate; throw new Error('db unavailable'); });
  assert.deepEqual(seen, []);
  await tick();
  assert.equal(queue.enqueue(async () => { seen.push(2); }), true);
  assert.equal(queue.enqueue(async () => { seen.push(3); }), false);
  assert.equal(await queue.flush(10), false);
  assert.equal(queue.stats.dropped, 1);
  release();
  assert.equal(await queue.flush(), true);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(queue.stats.failed, 1);
});

test('webhook audit defers serialization and database work, keeps redaction, and cleans only once', async () => {
  delete globalThis[Symbol.for('weacon.webhook-audit-last-cleanup')];
  const queue = createBackgroundLogQueue();
  const writes = [];
  let visited = false;
  const { recordWebhookAudit } = load('module/webhooks/audit.ts', {
    'server-only': {}, '../diagnostics/background-logs': { backgroundLogs: queue }, '../diagnostics/log-data': logData,
    '../rds': { executeWeacon: async (sql, params) => { writes.push({ sql, params }); } },
  });
  const request = new Request('https://example.test/weacon/meego-webhook?token=secret', { headers: { authorization: 'secret' } });
  const body = { get value() { visited = true; return 'ok'; }, token: 'secret' };
  recordWebhookAudit('meego', request, Date.now(), { status: 200, responseBody: { ok: true }, requestBody: body });
  assert.equal(visited, false);
  assert.equal(writes.length, 0);
  recordWebhookAudit('meego', request, Date.now(), { status: 200, responseBody: {} });
  await queue.flush();
  assert.equal(visited, true);
  assert.equal(writes.filter(({ sql }) => sql.startsWith('DELETE')).length, 1);
  assert.equal(JSON.stringify(writes).includes('secret'), false);
});

test('user Bot diagnostic logging never starts DB work in its caller', async () => {
  delete globalThis[Symbol.for('weacon.user-bot-log-last-cleanup')];
  const queue = createBackgroundLogQueue();
  const writes = [];
  const { recordUserBotLogBestEffort } = load('module/user-bot-gateway/logs.ts', {
    'server-only': {}, 'node:crypto': crypto, '../diagnostics/log-data': logData,
    '../diagnostics/background-logs': { backgroundLogs: queue },
    '../rds': { executeWeacon: async (sql, params) => { writes.push({ sql, params }); } },
  });
  for (let index = 0; index < 3; index++) recordUserBotLogBestEffort({ botId: 1, stage: 'ingress', eventType: 'received', result: 'success' });
  assert.equal(writes.length, 0);
  await queue.flush();
  assert.equal(writes.filter(({ sql }) => sql.startsWith('INSERT')).length, 3);
  assert.ok(writes[0].params.at(-1) instanceof Date);
  assert.equal(writes[0].sql.match(/\?/g).length, writes[0].params.length);
  assert.equal(writes.filter(({ sql }) => sql.startsWith('DELETE')).length, 1);
});

test('analytics returns before storage, preserves prompt/push context and orders confirm/delete', async () => {
  delete globalThis[Symbol.for('weacon.analytics-background-logs')];
  const writes = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const events = load('module/analytics/events.ts', {
    'server-only': {}, 'node:crypto': crypto,
    '../diagnostics/background-logs': { createBackgroundLogQueue },
    '../rds': {
      executeWeacon: async (sql, params) => { writes.push({ sql, params }); await gate; },
      queryOneWeaconRow: async () => { assert.fail('pending context must not query DB'); },
    },
  });
  const before = Date.now();
  await events.recordAnalyticsBestEffort({ eventId: 'prompt-id', eventName: 'prompt_submitted', eventSource: 'server',
    correlationId: 'action', actorSsoId: 'actor', properties: { is_first_turn: true, trigger: 'user' } });
  assert.equal(writes.length, 0);
  const context = await events.findPromptContext('action');
  assert.equal(context.actor_sso_id, 'actor');
  assert.equal(context.is_first_turn, 'true');
  assert.ok(new Date(context.occurred_at).getTime() >= before);
  await events.recordAnalyticsBestEffort({ eventId: 'push-id', eventName: 'bot_push_sent', eventSource: 'server',
    correlationId: 'push', actorSsoId: 'recipient', entityType: 'chat', entityId: 'chat', properties: { card_type: 'chat_completed', task_id: 'task' } });
  assert.equal((await events.findBotPush('push')).actor_sso_id, 'recipient');
  await tick();
  assert.equal(writes.length, 1);
  await events.markAnalyticsEventSucceededBestEffort('prompt-id');
  await events.deleteAnalyticsEventBestEffort('prompt-id');
  assert.equal(writes.length, 1, 'mutations must not wait for a blocked DB write');
  release();
  await events.analyticsLogs.flush();
  assert.deepEqual(writes.map(({ sql }) => sql.trim().split(' ')[0]), ['INSERT', 'DELETE', 'INSERT']);
  assert.equal(writes[0].params[4].toISOString(), context.occurred_at);
  assert.equal(writes[0].sql.match(/\?/g).length, writes[0].params.length);
});

test('rejected prompts queued behind a slow insert never reach DB and failure never leaks to business', async () => {
  delete globalThis[Symbol.for('weacon.analytics-background-logs')];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const writes = [];
  const events = load('module/analytics/events.ts', {
    'server-only': {}, 'node:crypto': crypto, '../diagnostics/background-logs': { createBackgroundLogQueue },
    '../rds': { executeWeacon: async (_sql, params) => { writes.push(params[0]); await gate; throw new Error('db down'); } },
  });
  await events.recordAnalyticsBestEffort({ eventId: 'blocker', eventName: 'page_viewed', eventSource: 'client' });
  await tick();
  await events.recordAnalyticsBestEffort({ eventId: 'rejected', eventName: 'prompt_submitted', eventSource: 'server' });
  await events.deleteAnalyticsEventBestEffort('rejected');
  release();
  await events.analyticsLogs.flush();
  assert.deepEqual(writes, ['blocker']);
  assert.equal(events.analyticsLogs.stats.failed, 1);
});

test('diagnostic sanitization bounds oversized arrays and retains secret redaction', () => {
  const input = { token: 'secret', rows: Array.from({ length: 100_000 }, (_, index) => ({ index })) };
  const text = JSON.stringify(logData.sanitizeLogData(input, /token/));
  assert.ok(text.length < 200_000);
  assert.ok(text.includes('[truncated]'));
  assert.equal(text.includes('secret'), false);
  const circular = {}; circular.self = circular;
  assert.doesNotThrow(() => JSON.stringify(logData.sanitizeLogData(circular, /token/)));
});
