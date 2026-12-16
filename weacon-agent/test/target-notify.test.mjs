import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['dist/cli.js', ...args], { cwd: path.resolve(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
async function endpoint(t, handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}
async function bodyOf(req) { let raw = ''; for await (const chunk of req) raw += chunk; return JSON.parse(raw); }
function json(res, status, body) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
function homeOf(t) { const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-target-notify-')); t.after(() => fs.rmSync(home, { recursive: true, force: true })); return home; }

test('CLI sends normalized emails through local broker and surfaces the exact permission rejection', async (t) => {
  const home = homeOf(t);
  const requests = [];
  const localUrl = await endpoint(t, async (req, res) => {
    assert.equal(req.url, '/internal/notify'); assert.equal(req.headers.authorization, 'Bearer task-token');
    const body = await bodyOf(req); requests.push(body);
    json(res, 403, { ok: false, code: 'MAIN_BOT_NOTIFY_FORBIDDEN', error: '你暂未开通主 Bot 通知权限，请联系平台管理员开通白名单权限。' });
  });
  const env = { ...process.env, HOME: home, WEACON_AGENT_LOCAL_URL: localUrl, WEACON_TASK_CONTEXT_TOKEN: 'task-token' };
  const result = await run(['notify', '请验收', '--targetUsersEmail', 'B@example.com,a@example.com', 'b@example.com', '--json'], env);
  assert.equal(result.code, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).code, 'MAIN_BOT_NOTIFY_FORBIDDEN');
  assert.match(JSON.parse(result.stdout).error, /平台管理员/);
  assert.deepEqual(requests[0].input.targetUsersEmail, ['a@example.com', 'b@example.com']);
  assert.equal(requests[0].input.channel, 'bot');
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'callback-outbox')), false);
});
test('CLI rejects User Bot and channel/form combinations before contacting a broker', async (t) => {
  const env = { ...process.env, HOME: homeOf(t), WEACON_TASK_CONTEXT_TOKEN: '', WEACON_AGENT_LOCAL_URL: '' };
  for (const args of [['--botid', 'cli_app'], ['--channel', 'all'], ['--channel', 'platform'], ['--form-json', '{}'], ['--groupid', 'oc_x']]) {
    const result = await run(['notify', 'hello', '--targetUsersEmail', 'a@example.com', ...args], env);
    assert.equal(result.code, 1);
    if (args[0] === '--botid') assert.match(result.stderr, /暂时只支持主 Bot/);
    assert.doesNotMatch(result.stderr, /需要运行中的新版/);
  }
});
test('expired task identity never falls back to a valid host control token', async (t) => {
  const home = homeOf(t); let requests = 0;
  const url = await endpoint(t, (_req, res) => { requests++; json(res, 200, { ok: true }); });
  fs.mkdirSync(path.join(home, '.weacon'));
  fs.writeFileSync(path.join(home, '.weacon', 'agent-local-control.json'), JSON.stringify({ url, token: 'host-token', pid: process.pid }));
  const result = await run(['notify', 'hello', '--targetUsersEmail', 'a@example.com'], {
    ...process.env, HOME: home, WEACON_TASK_CONTEXT_TOKEN: '', WEACON_AGENT_LOCAL_URL: url,
  });
  assert.equal(result.code, 1); assert.equal(requests, 0);
});
test('notify-status preserves eventId and returns a failing exit status for partial delivery', async (t) => {
  const eventId = crypto.randomUUID(); const home = homeOf(t);
  const url = await endpoint(t, async (req, res) => {
    assert.deepEqual(await bodyOf(req), { operation: 'status', eventId });
    json(res, 200, { ok: true, eventId, status: 'partial_failed', results: [{ email: 'a@example.com', status: 'sent' }, { email: 'b@example.com', status: 'failed' }] });
  });
  const result = await run(['notify-status', '--event-id', eventId, '--json'], { ...process.env, HOME: home, WEACON_TASK_CONTEXT_TOKEN: 'token', WEACON_AGENT_LOCAL_URL: url });
  assert.equal(result.code, 1); assert.equal(JSON.parse(result.stdout).status, 'partial_failed');
});
test('resident outbox survives network failure, retains event ID, and stops retrying forbidden requests', async (t) => {
  const home = homeOf(t);
  const prev = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  t.after(() => { for (const [key, value] of Object.entries(prev)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.HOME = home; process.env.WEACON_AUTH = 'resident-only-secret';
  const requests = []; let forbidden = false;
  process.env.WEACON_URL = await endpoint(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer resident-only-secret');
    if (req.method === 'GET') { json(res, 404, { ok: false, code: 'NOTIFY_NOT_FOUND' }); return; }
    requests.push(await bodyOf(req));
    json(res, forbidden ? 403 : 503, forbidden ? { ok: false, code: 'MAIN_BOT_NOTIFY_FORBIDDEN', error: '请联系平台管理员开通白名单权限。' } : { ok: false, error: 'retry' });
  });
  const outbox = await import('../dist/target-notify-outbox.js');
  const input = { eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), message: '部署完成', targetUsersEmail: ['a@example.com'] };
  const first = await outbox.sendTargetNotify(input);
  assert.equal(first.body.status, 'queued');
  const dir = path.join(home, '.weacon', 'target-notify-outbox');
  const file = path.join(dir, `${input.eventId}.json`);
  const envelope = JSON.parse(fs.readFileSync(file));
  assert.equal(JSON.stringify(envelope).includes('resident-only-secret'), false);
  envelope.nextAttemptAt = 0; fs.writeFileSync(file, JSON.stringify(envelope));
  forbidden = true;
  await outbox.flushTargetNotifyOutbox();
  const receipt = await outbox.inspectTargetNotify(input.eventId);
  assert.equal(receipt.statusCode, 403); assert.match(receipt.body.error, /平台管理员/);
  await outbox.flushTargetNotifyOutbox();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].eventId, requests[1].eventId);
});

test('an expired local retry reconciles an accepted remote request instead of reporting false expiry', async (t) => {
  const home = homeOf(t);
  const prev = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  t.after(() => { for (const [key, value] of Object.entries(prev)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.HOME = home; process.env.WEACON_AUTH = 'resident-secret';
  let posts = 0;
  process.env.WEACON_URL = await endpoint(t, async (req, res) => {
    if (req.method === 'POST') { posts++; json(res, 503, { ok: false, error: 'lost response' }); return; }
    json(res, 200, { ok: true, status: 'sent', eventId: new URL(req.url, 'http://local').searchParams.get('eventId') });
  });
  const outbox = await import('../dist/target-notify-outbox.js');
  const input = { eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), message: 'hello', targetUsersEmail: ['a@example.com'] };
  await outbox.sendTargetNotify(input);
  const file = path.join(home, '.weacon', 'target-notify-outbox', `${input.eventId}.json`);
  const envelope = JSON.parse(fs.readFileSync(file));
  envelope.input.createdAt = new Date(Date.now() - 601000).toISOString(); envelope.nextAttemptAt = 0;
  fs.writeFileSync(file, JSON.stringify(envelope));
  await outbox.flushTargetNotifyOutbox();
  assert.equal(posts, 1); assert.equal(fs.existsSync(file), false);
  assert.equal((await outbox.inspectTargetNotify(input.eventId)).body.status, 'sent');
});

test('old resident Agents are reported as unsupported instead of silently targeting the owner', async (t) => {
  const url = await endpoint(t, (_req, res) => json(res, 404, { ok: false, error: 'not found' }));
  const result = await run(['notify', 'hello', '--targetUsersEmail', 'a@example.com', '--json'], {
    ...process.env, HOME: homeOf(t), WEACON_TASK_CONTEXT_TOKEN: 'task', WEACON_AGENT_LOCAL_URL: url,
  });
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stdout).code, 'NOTIFY_AGENT_UNSUPPORTED');
});

test('rebinding the resident Agent never sends an old queued notification under the new identity', async (t) => {
  const home = homeOf(t);
  const prev = { HOME: process.env.HOME, WEACON_URL: process.env.WEACON_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  t.after(() => { for (const [key, value] of Object.entries(prev)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.HOME = home; process.env.WEACON_AUTH = 'original-binding';
  let requests = 0;
  process.env.WEACON_URL = await endpoint(t, (_req, res) => { requests++; json(res, 503, { ok: false }); });
  const outbox = await import('../dist/target-notify-outbox.js');
  const input = { eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), message: 'hello', targetUsersEmail: ['a@example.com'] };
  await outbox.sendTargetNotify(input);
  process.env.WEACON_AUTH = 'new-owner-binding';
  const result = await outbox.inspectTargetNotify(input.eventId);
  assert.equal(result.statusCode, 403); assert.equal(result.body.code, 'NOTIFY_BINDING_CHANGED');
  assert.equal(requests, 1);
});
