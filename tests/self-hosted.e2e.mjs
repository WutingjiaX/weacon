import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeAccount } from '../shared/accounts.mjs';
import { freePort, random, sandbox, startServer, testDatabase, until } from './fixture.mjs';

const basePath = JSON.parse(readFileSync('platform/.next/routes-manifest.json', 'utf8')).basePath;
const browserEnabled = process.env.WEACON_TEST_BROWSER === '1';

async function terminalRoundTrip(url, ticket) {
  const endpoint = new URL(ticket.endpoint, url);
  endpoint.protocol = 'ws:';
  const socket = new WebSocket(endpoint, ['weacon-terminal', 'bearer.' + ticket.gatewayToken]);
  const sentinel = random().slice(0, 12);
  try {
    await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('No terminal output')), 15_000);
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: 'resize', rows: 30, cols: 120 }));
        // The echoed command must not count as a response.
        const data = "printf 'weacon-%s\\n' '" + sentinel + "'\r";
        socket.send(JSON.stringify({ type: 'input', data }));
      };
      socket.onmessage = event => {
        const message = JSON.parse(event.data);
        if (message.type === 'output') output += message.data;
        if (output.includes('weacon-' + sentinel)) {
          clearTimeout(timer);
          resolve();
        }
      };
      socket.onclose = event => {
        clearTimeout(timer);
        reject(new Error('Terminal closed with code ' + event.code));
      };
    });
  } finally { socket.close(); }
}

test('production platform and a real device on an isolated account', { timeout: 180_000 }, async t => {
  const db = testDatabase();
  const owner = await makeAccount('owner-' + random().slice(0, 12) + '@example.test');
  const other = await makeAccount('other-' + random().slice(0, 12) + '@example.test');
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port + basePath;
  const { home, env, clean } = sandbox();
  const server = startServer(['scripts/start.mjs'], {
    ...env, ...db, WEACON_PORT: String(port), WEACON_PUBLIC_URL: base,
    WEACON_SESSION_SECRET: random(), WEACON_AGENT_WS_GATEWAY_SECRET: random(),
    WEACON_ACCOUNTS: [owner.record, other.record].join(','), WEACON_SUPER_ADMIN_EMAILS: owner.email,
  });
  const cli = (args, input) => spawnSync(process.execPath, ['scripts/cli.mjs', ...args],
    { env, encoding: 'utf8', input, timeout: 60_000 });
  let started = false;
  t.after(async () => {
    try {
      if (started) assert.equal(cli(['stop']).status, 0);
    } finally {
      await server.stop();
      clean();
    }
  });
  const request = (path, body, cookie, headers = {}) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  await server.ready(base + '/api/auth/providers');
  const destination = await request('/tasks?filter=active');
  assert.equal(destination.status, 307);
  const redirect = new URL(destination.headers.get('location'), base);
  assert.equal(redirect.origin, new URL(base).origin);
  assert.equal(redirect.searchParams.get('return_to'), basePath + '/tasks?filter=active');
  assert.deepEqual(await (await request('/api/auth/providers')).json(), { local: true, oidc: false });
  assert.equal((await request('/api/tasks')).status, 401);
  assert.equal((await request('/api/agents')).status, 401);
  assert.equal((await request('/api/callback', { agentId: 'unknown', type: 'done' })).status, 401);
  assert.equal((await request('/api/auth/exchange', { email: owner.email, password: 'invalid' })).status, 401);
  assert.equal((await request('/api/auth/exchange', {}, null, { origin: 'https://other.example.test' })).status, 403);
  for (const path of ['/api/webhook/bot-notify', '/api/webhook/resume-chat', '/meego-webhook',
    '/api/orca/jobs', '/api/user/bots', '/api/lark/card-callback', '/api/public/chat-session-exports']) {
    assert.equal((await request(path, {})).status, 404, path);
  }
  async function login({ email, password }) {
    const result = await request('/api/auth/exchange', { email, password });
    assert.equal(result.status, 200);
    const cookie = result.headers.get('set-cookie');
    assert.ok(cookie?.includes('HttpOnly') && cookie.toLowerCase().includes('samesite=lax'));
    return cookie.split(';')[0];
  }
  const cookie = await login(owner);
  const secondCookie = await login(other);
  async function api(path, body, session = cookie) {
    const result = await request('/api' + path, body, session);
    const json = await result.json().catch(() => ({}));
    assert.ok(result.ok && json.ok, path + ' ' + result.status + ' ' + (json.error || 'request failed'));
    return json;
  }
  const { user } = await api('/auth/me');
  assert.equal(user.email, owner.email);
  assert.equal(user.isSuperAdmin, true);
  assert.equal((await api('/auth/me', undefined, secondCookie)).user.isSuperAdmin, false);
  assert.deepEqual(user.integrations, { bots: false, orca: false });
  t.diagnostic('Local login, private routes, plugin defaults and origin checks passed');
  await t.test('team membership and personal Agent bundles are isolated', async () => {
    const name = 'Team ' + random().slice(0, 12);
    const { team } = await api('/teams', { name });
    assert.ok((await api('/teams')).teams.some(item => item.id === team.id && item.name === name));
    assert.ok(!(await api('/teams', undefined, secondCookie)).teams.some(item => item.id === team.id));
    const bundle = { name: 'Demo', agentsMd: '# Instructions', skills: [{ path: 'demo/SKILL.md', content: 'Demo skill' }] };
    const { agent } = await api('/user/agent-configs', bundle);
    assert.equal(agent.agentsMd, bundle.agentsMd);
    assert.equal(agent.skills[0].content, bundle.skills[0].content);
    assert.ok(!(await api('/user/agent-configs', undefined, secondCookie)).agents.some(item => item.id === agent.id));
    const path = '/teams/' + team.id + '/agent-configs';
    const { agent: shared } = await api(path, bundle);
    assert.ok((await api(path)).agents.some(item => item.id === shared.id));
    assert.ok([403, 404].includes((await request('/api' + path, undefined, secondCookie)).status));
  });
  const binding = await api('/devbox/keys', { deviceType: 'devbox' });
  const devicePort = await freePort();
  const controlPort = await freePort();
  started = true;
  const start = cli(['start', '-b', base, '--ws', '--port', String(devicePort),
    '--control-port', String(controlPort), '--prompt-auth'], binding.key + '\n');
  assert.ok(![start.stdout, start.stderr].some(output => output?.includes(binding.key)), 'CLI printed a binding key');
  assert.equal(start.status, 0, (start.stdout + start.stderr).slice(-600));
  const agentId = readFileSync(join(home, '.weacon/agent-id'), 'utf8').trim();
  const device = (await api('/agents')).agents.find(a => a.agent_id === agentId);
  assert.equal(device?.transport_mode, 'reverse-ws');
  assert.equal(device?.device_type, 'devbox');
  assert.equal((await api('/agents', undefined, secondCookie)).agents.length, 0);
  const dispatch = '/agents/' + agentId + '/action';
  assert.ok([403, 404].includes((await request('/api' + dispatch, { type: 'ping' }, secondCookie)).status));
  const action = (type, payload) => api(dispatch, { type, payload });
  assert.equal((await action('ping')).body.result.pong, true);
  t.diagnostic('Supervisor, outbound WebSocket, ping and account isolation passed');

  const repo = join(home, 'sample repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), 'Weacon E2E\n');
  for (const args of [['init', '-b', 'main'], ['add', 'README.md'], ['commit', '-m', 'Fixture']]) {
    const git = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
  }
  const link = await action('repo-link', { path: repo, name: 'demo' });
  await until('repository link', async () => JSON.stringify((await action('repo-list')).body.result).includes('demo'));
  const task = await api('/tasks', { agentId, name: 'Weacon E2E', repos: [{ name: 'demo', branch: 'main' }] });
  const ready = await until('task creation', async () => {
    const record = (await api('/tasks?agentId=' + agentId)).tasks.find(item => item.task_id === task.taskId);
    if (record?.status === 'failed') assert.fail('Task creation failed');
    return record?.status === 'ready' && record;
  });
  assert.equal(ready.agent_id, agentId);
  const worktree = join(home, '.weacon/tasks', task.taskId, 'worktree/demo');
  assert.equal(readFileSync(join(worktree, 'README.md'), 'utf8'), 'Weacon E2E\n');
  assert.ok(existsSync(join(worktree, '.git')));
  assert.ok([403, 404].includes((await request('/api/tasks?agentId=' + agentId, undefined, secondCookie)).status));
  await until('notifications', async () => (await api('/notifications')).items.some(
    item => item.action_id === link.actionId && item.action_type === 'repo-link' && item.stage === 'done'));
  assert.equal((await api('/notifications', undefined, secondCookie)).items.length, 0);
  const runs = (await api('/actions?agentId=' + agentId)).runs;
  assert.ok(runs.some(run => run.action_id === task.actionId && run.action_type === 'task-create'));
  assert.ok((await api('/actions/' + task.actionId)).events.some(e => e.type === 'done'));
  t.diagnostic('Git repository, task worktree, callback, action history and bell passed');

  await t.test('shell over the outbound connection', async () => {
    const path = '/tasks/' + task.taskId + '/terminal';
    const ticket = await api(path, { operation: 'attach' });
    try { await terminalRoundTrip(base, ticket); }
    finally { await api(path, { operation: 'terminate' }); }
  });
  if (browserEnabled) {
    const { browserSmoke } = await import('./browser.mjs');
    await t.test('browser login and workspace', () => browserSmoke(base, owner));
  }
  assert.ok(!server.logs().includes(binding.key), 'Server printed a binding key');
  assert.ok(!server.logs().includes(owner.password), 'Server printed an account password');
  assert.ok(!readFileSync(join(home, '.weacon/weacon-cli.log'), 'utf8').includes(binding.key), 'Supervisor logged a binding key');
});

test('webhook adapter requires a separate credential and leaves unrelated plugins disabled', async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port + basePath;
  const { env, clean } = sandbox();
  const webhook = random();
  const server = startServer(['scripts/start.mjs'], {
    ...env, ...testDatabase(), WEACON_PORT: String(port), WEACON_PUBLIC_URL: base,
    WEACON_SESSION_SECRET: random(), WEACON_AGENT_WS_GATEWAY_SECRET: random(),
    WEACON_ACCOUNTS: (await makeAccount('webhooks@example.test')).record, WEACON_WEBHOOK_SECRET: webhook,
  });
  t.after(async () => {
    try { await server.stop(); } finally { clean(); }
  });
  await server.ready(base + '/api/auth/providers');
  const send = (path, token, body = '{}') => fetch(base + path, {
    method: 'POST', body, redirect: 'manual',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  });
  const path = '/api/webhook/resume-chat';
  assert.equal((await send(path, random())).status, 401);
  assert.equal((await send(path, webhook, '{')).status, 400);
  assert.equal((await send(path, webhook)).status, 200);
  assert.equal((await send('/meego-webhook', webhook)).status, 404);
  assert.ok(!server.logs().includes(webhook));
});
