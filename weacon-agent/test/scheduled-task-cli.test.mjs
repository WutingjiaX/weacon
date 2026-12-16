import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../dist/server.js';
import { clearTaskContexts, taskContextEnv } from '../dist/task-context.js';

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['dist/cli.js', ...args], {
      cwd: path.resolve(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('schedule CLI binds creation to the current task context', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-schedule-cli-'));
  const previous = {
    HOME: process.env.HOME,
    WEACON_URL: process.env.WEACON_URL,
    WEACON_AUTH: process.env.WEACON_AUTH,
    WEACON_AGENT_LOCAL_URL: process.env.WEACON_AGENT_LOCAL_URL,
  };
  process.env.HOME = home;
  process.env.WEACON_AUTH = 'bound-agent-key';
  let received;
  const platform = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = {
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null,
    };
    if (req.url.endsWith('/trigger')) {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, runId: 'run-manual', status: 'queued', scheduleId: 'schedule-2', requestId: received.body.requestId }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.method === 'GET'
      ? { ok: true, schedules: [
        { schedule_id: 'schedule-1', name: 'Daily review', enabled: 1, frequency: 'daily', task_id: 'task-current', provider: 'codex' },
        { schedule_id: 'schedule-2', name: 'Other Task review', enabled: 1, frequency: 'weekly', task_id: 'task-other', provider: 'claude-code' },
      ] }
      : req.method === 'DELETE'
        ? { ok: true }
        : { ok: true, schedule: { schedule_id: 'schedule-1', name: 'Daily review' } }));
  });
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
  const platformAddress = platform.address();
  assert(platformAddress && typeof platformAddress === 'object');
  process.env.WEACON_URL = `http://127.0.0.1:${platformAddress.port}`;
  const agent = await startServer(0);
  process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${agent.port}`;
  const contextEnv = taskContextEnv('task-current', 'codex');
  t.after(async () => {
    await agent.close();
    await new Promise((resolve) => platform.close(resolve));
    clearTaskContexts();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  const result = await runCli([
    'schedule', 'create', '--name', 'Daily review', '--prompt', 'Review the project', '--daily', '--at', '09:30',
    '--request-id', '11111111-1111-4111-8111-111111111111', '--json',
  ], { ...process.env, ...contextEnv });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).schedule.schedule_id, 'schedule-1');
  assert.equal(received.url, '/api/agents/scheduled-tasks');
  assert.equal(received.authorization, 'Bearer bound-agent-key');
  assert.equal(received.body.taskId, 'task-current');
  assert.equal(received.body.provider, 'codex');
  assert.equal(received.body.frequency, 'daily');
  assert.equal(received.body.requestId, '11111111-1111-4111-8111-111111111111');
  assert.equal('ownerSsoId' in received.body, false);

  const onceResult = await runCli([
    'schedule', 'create', '--name', 'Release check', '--prompt', 'Check the release', '--once', '2099-09-05 18:30',
    '--request-id', '22222222-2222-4222-8222-222222222222', '--json',
  ], { ...process.env, ...contextEnv });
  assert.equal(onceResult.code, 0, onceResult.stderr);
  assert.equal(received.body.frequency, 'once');
  assert.equal(received.body.runOnceAt, '2099-09-05 18:30');
  assert.equal(received.body.timeOfDay, '');
  assert.equal(received.body.taskId, 'task-current');
  assert.equal(received.body.provider, 'codex');

  const intervalResult = await runCli([
    'schedule', 'create', '--name', 'Monitor', '--prompt', 'Check the release', '--interval', '10', '--start-at', 'now',
    '--end-at', '2099-09-05 18:30', '--request-id', '44444444-4444-4444-8444-444444444444', '--json',
  ], { ...process.env, ...contextEnv });
  assert.equal(intervalResult.code, 0, intervalResult.stderr);
  assert.equal(received.body.frequency, 'interval');
  assert.equal(received.body.intervalStartAt, 'now');
  assert.equal(received.body.intervalMinutes, 10);
  assert.equal(received.body.intervalEndAt, '2099-09-05 18:30');
  assert.equal(received.body.taskId, 'task-current');

  const listResult = await runCli(['schedule', 'list', '--json'], { ...process.env, ...contextEnv });
  assert.equal(listResult.code, 0, listResult.stderr);
  const listed = JSON.parse(listResult.stdout).schedules;
  assert.equal(listed[0].schedule_id, 'schedule-1');
  assert.equal(listed[1].task_id, 'task-other');
  assert.equal(listed[1].provider, 'claude-code');
  assert.equal(received.method, 'GET');
  assert.match(received.url, /^\/api\/agents\/scheduled-tasks\?/);
  assert.match(received.url, /taskId=task-current/);
  assert.match(received.url, /provider=codex/);

  const updateResult = await runCli([
    'schedule', 'update', 'schedule-1', '--name', 'Weekly review', '--weekly', 'monday', '--at', '10:15', '--json',
  ], { ...process.env, ...contextEnv });
  assert.equal(updateResult.code, 0, updateResult.stderr);
  assert.equal(received.method, 'PUT');
  assert.equal(received.url, '/api/agents/scheduled-tasks/schedule-1');
  assert.equal(received.body.taskId, 'task-current');
  assert.equal(received.body.name, 'Weekly review');
  assert.equal(received.body.frequency, 'weekly');
  assert.equal(received.body.weekday, 1);
  assert.equal(received.body.timeOfDay, '10:15');

  const intervalUpdate = await runCli([
    'schedule', 'update', 'schedule-1', '--end-at', 'permanent', '--json',
  ], { ...process.env, ...contextEnv });
  assert.equal(intervalUpdate.code, 0, intervalUpdate.stderr);
  assert.equal(received.method, 'PUT');
  assert.equal(received.body.intervalEndAt, null);
  assert.equal('intervalStartAt' in received.body, false);
  assert.equal('frequency' in received.body, false);

  const enableResult = await runCli(['schedule', 'enable', 'schedule-1', '--json'], { ...process.env, ...contextEnv });
  assert.equal(enableResult.code, 0, enableResult.stderr);
  assert.equal(received.method, 'PATCH');
  assert.equal(received.body.enabled, true);
  const disableResult = await runCli(['schedule', 'disable', 'schedule-1', '--json'], { ...process.env, ...contextEnv });
  assert.equal(disableResult.code, 0, disableResult.stderr);
  assert.equal(received.body.enabled, false);

  const deleteResult = await runCli(['schedule', 'delete', 'schedule-1', '--json'], { ...process.env, ...contextEnv });
  assert.equal(deleteResult.code, 0, deleteResult.stderr);
  assert.equal(received.method, 'DELETE');
  assert.equal(received.url, '/api/agents/scheduled-tasks/schedule-1');
  assert.equal(received.body.taskId, 'task-current');

  const triggerResult = await runCli([
    'schedule', 'trigger', 'schedule-2', '--request-id', '33333333-3333-4333-8333-333333333333', '--json',
  ], { ...process.env, ...contextEnv });
  assert.equal(triggerResult.code, 0, triggerResult.stderr);
  assert.equal(JSON.parse(triggerResult.stdout).runId, 'run-manual');
  assert.equal(received.url, '/api/agents/scheduled-tasks/schedule-2/trigger');
  assert.equal(received.authorization, 'Bearer bound-agent-key');
  assert.equal(received.body.taskId, 'task-current');
  assert.equal(received.body.provider, 'codex');
  assert.equal(received.body.requestId, '33333333-3333-4333-8333-333333333333');
  assert.equal('ownerSsoId' in received.body, false);

  const generated = await runCli(['schedule', 'trigger', 'schedule-2', '--json'], { ...process.env, ...contextEnv });
  assert.equal(generated.code, 0, generated.stderr);
  assert.match(JSON.parse(generated.stdout).requestId, /^[a-f0-9-]{36}$/);
  const lastRequest = received;
  const invalid = await runCli(['schedule', 'trigger', 'schedule-2', '--request-id', 'invalid', '--json'], { ...process.env, ...contextEnv });
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /UUID/);
  assert.equal(received, lastRequest);
  const unauthorized = await fetch(`${process.env.WEACON_AGENT_LOCAL_URL}/internal/scheduled-tasks/schedule-2/trigger`, {
    method: 'POST', headers: { authorization: 'Bearer invalid-token' }, body: JSON.stringify({ requestId: '33333333-3333-4333-8333-333333333333' }),
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(received, lastRequest);
});

test('schedule CLI keeps recurring and once timing options exclusive', async () => {
  const combined = await runCli([
    'schedule', 'create', '--name', 'Invalid', '--prompt', 'Review', '--once', '2099-09-05 18:30', '--daily',
  ], process.env);
  assert.equal(combined.code, 1);
  assert.match(combined.stderr, /choose exactly one of --once, --daily, --weekly, or --interval/);

  const missingAt = await runCli([
    'schedule', 'create', '--name', 'Invalid', '--prompt', 'Review', '--daily',
  ], process.env);
  assert.equal(missingAt.code, 1);
  assert.match(missingAt.stderr, /--at is required/);

  const invalidDate = await runCli([
    'schedule', 'create', '--name', 'Invalid', '--prompt', 'Review', '--once', '2099-02-31 09:00',
  ], process.env);
  assert.equal(invalidDate.code, 1);
  assert.match(invalidDate.stderr, /once time must use YYYY-MM-DD HH:mm/);

  const interval = ['schedule', 'create', '--name', 'Invalid', '--prompt', 'Review', '--interval'];
  for (const [options, message] of [
    [['10'], /--start-at is required/],
    [['1.5', '--start-at', 'now'], /positive integer/],
    [['10', '--start-at', '2099-09-05 18:30', '--end-at', '2099-09-05 18:29'], /end cannot be before the start/],
    [['10', '--start-at', 'now', '--at', '09:30'], /cannot be combined/],
  ]) {
    const invalid = await runCli([...interval, ...options], process.env);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, message);
  }
});

test('schedule CLI rejects calls outside a Weacon Task chat', async () => {
  const result = await runCli([
    'schedule', 'create', '--name', 'Daily review', '--prompt', 'Review', '--daily', '--at', '09:30',
  ], { ...process.env, WEACON_AGENT_LOCAL_URL: '', WEACON_TASK_CONTEXT_TOKEN: '' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /must run inside a Weacon Task chat/);
});

test('schedule trigger outside a Task prints a reusable request ID without executing', async () => {
  const result = await runCli(['schedule', 'trigger', 'schedule-1', '--json'], {
    ...process.env, WEACON_AGENT_LOCAL_URL: '', WEACON_TASK_CONTEXT_TOKEN: '',
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /must run inside a Weacon Task chat/);
  assert.match(result.stderr, /retry with --request-id [a-f0-9-]{36}/);
});
