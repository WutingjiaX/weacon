import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { freePort, random, sandbox, until } from './fixture.mjs';

test('quickstart builds, binds a real device and preserves state across restarts', { timeout: 1_200_000 }, async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port + '/weacon';
  const { home, env, clean } = sandbox();
  const cwd = join(home, 'install');
  const project = 'weacon-test-' + random().slice(0, 10);
  const dockerEnv = {
    HOME: process.env.HOME, PATH: process.env.PATH, COMPOSE_PROJECT_NAME: project,
    WEACON_PORT: String(port), COMPOSE_PROGRESS: 'plain',
  };
  for (const key of ['DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'XDG_RUNTIME_DIR', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) {
    if (process.env[key]) dockerEnv[key] = process.env[key];
  }
  // Give the real installer its own checkout. Never touch a developer's .env or volumes.
  for (const file of ['.dockerignore', '.npmrc', 'Dockerfile', 'LICENSE', 'compose.yaml', 'package.json',
    'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'orca-plugin', 'scripts', 'shared', 'platform',
    'weacon-agent/package.json', 'weacon-cli/package.json', 'weacon-mac/package.json', 'dashboard/package.json']) {
    cpSync(file, join(cwd, file), { recursive: true,
      filter: path => !/^(?:\.env.*|\.next|\.git|node_modules|dist|.*\.tsbuildinfo)$/.test(basename(path)) });
  }
  const run = (cmd, args) => spawnSync(cmd, args, { cwd, env: dockerEnv, encoding: 'utf8', timeout: 900_000, maxBuffer: 8 * 1024 * 1024 });
  const compose = (...args) => run('docker', ['compose', ...args]);
  const cli = (args, input) => spawnSync(process.execPath, ['scripts/cli.mjs', ...args],
    { env, input, encoding: 'utf8', timeout: 60_000 });
  let started = false;
  t.after(() => {
    try {
      if (started) cli(['stop']);
      const down = compose('down', '--volumes', '--rmi', 'local');
      if (down.status !== 0) throw new Error('Failed to remove disposable Compose project ' + project);
    } finally { clean(); }
  });
  const email = 'quickstart@example.test';
  const startup = run('./scripts/quickstart.sh', [email]);
  assert.equal(startup.status, 0, startup.stderr?.slice(-1000));
  const password = startup.stdout.split(email + '\n')[1]?.split('\n')[0];
  assert.ok(password && password.length >= 24);
  const runtime = compose('exec', '-T', 'platform', 'sh', '-ec',
    'test "$(id -u)" != 0 && test ! -e .env && test ! -e .git && test -z "$WEACON_DB_ROOT_PASSWORD"');
  assert.equal(runtime.status, 0);
  const request = (route, body, cookie) => fetch(base + '/api' + route, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, signal: AbortSignal.timeout(10_000),
  });
  const login = await request('/auth/exchange', { email, password });
  assert.equal(login.status, 200);
  const session = login.headers.get('set-cookie').split(';')[0];
  const binding = await (await request('/devbox/keys', { deviceType: 'devbox' }, session)).json();
  assert.ok(binding.key);
  started = true;
  const start = cli(['start', '-b', base, '--prompt-auth', '--ws', '--port', String(await freePort()),
    '--control-port', String(await freePort())], binding.key + '\n');
  assert.equal(start.status, 0, 'Supervisor failed to start');
  const id = readFileSync(join(home, '.weacon/agent-id'), 'utf8').trim();
  const ping = async () => {
    const response = await request('/agents/' + id + '/action', { type: 'ping' }, session);
    return response.ok && (await response.json()).body?.result?.pong === true;
  };
  assert.ok(await ping());
  const saved = readFileSync(join(cwd, '.env'), 'utf8');
  assert.equal(compose('restart', 'platform').status, 0);
  await until('agent reconnect after restart', () => ping().catch(() => false), 90_000);
  const again = run('./scripts/quickstart.sh', [email]);
  assert.equal(again.status, 0);
  assert.ok(!again.stdout.includes(password));
  assert.ok(readFileSync(join(cwd, '.env'), 'utf8') === saved);
  const logs = compose('logs', 'platform').stdout;
  assert.ok(!logs.includes(binding.key) && !logs.includes(password));
});
