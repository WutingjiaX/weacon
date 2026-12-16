import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import test from 'node:test';

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['dist/cli.js', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('bot-setting forwards partial JSON config through the resident agent', async (t) => {
  let received;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received = { url: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, botId: 7, appId: 'cli_test' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const config = { botId: 7, groupChat: { allowGroupMentionsFromOthers: true } };
  const result = await run(['bot-setting', '--update-config', JSON.stringify(config), '--json'], {
    ...process.env,
    WEACON_AGENT_LOCAL_URL: `http://127.0.0.1:${address.port}`,
    WEACON_TASK_CONTEXT_TOKEN: 'context-token',
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(received, {
    url: '/internal/bot-setting', authorization: 'Bearer context-token',
    body: { operation: 'update-config', config },
  });
  assert.equal(JSON.parse(result.stdout).botId, 7);
});

test('bot-setting rejects malformed update JSON before making a request', async () => {
  const result = await run(['bot-setting', '--update-config', '{broken'], process.env);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /must be valid JSON/);
});

test('bot-setting cancels a waiting provisioning job on SIGINT', async (t) => {
  const operations = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      operations.push(body.operation);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body.operation === 'provision'
        ? { ok: true, provisioning: { id: 'job-1', status: 'waiting', qrValue: 'qr-payload', message: 'scan' } }
        : { ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const child = spawn(process.execPath, ['dist/cli.js', 'bot-setting', '--json'], {
    env: {
      ...process.env,
      WEACON_AGENT_LOCAL_URL: `http://127.0.0.1:${address.port}`,
      WEACON_TASK_CONTEXT_TOKEN: 'context-token',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let interrupted = false;
  child.stdout.on('data', () => {
    if (!interrupted) { interrupted = true; child.kill('SIGINT'); }
  });
  const exit = await new Promise((resolve) => child.on('close', (code) => resolve(code)));
  assert.equal(exit, 130);
  assert.deepEqual(operations, ['provision', 'cancel']);
});
