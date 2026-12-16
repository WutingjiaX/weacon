import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export const random = () => randomBytes(32).toString('hex');

export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

export async function until(label, probe, ms = 20_000) {
  const limit = Date.now() + ms;
  do {
    const value = await probe();
    if (value) return value;
    await delay(150);
  } while (Date.now() < limit);
  assert.fail('Timed out waiting for ' + label);
}

export function sandbox() {
  const home = realpathSync(mkdtempSync('/tmp/weacon-run-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const tool of ['git', 'tmux', 'rg']) {
    const found = spawnSync('which', [tool], { encoding: 'utf8' });
    if (!found.status && found.stdout.trim().startsWith('/')) symlinkSync(found.stdout.trim(), join(bin, tool));
  }
  const env = {
    HOME: home, LANG: 'en_US.UTF-8', PATH: bin + ':/usr/bin:/bin:/usr/sbin:/sbin',
    SHELL: '/bin/bash', TERM: 'xterm-256color', TMUX_TMPDIR: home, TMPDIR: home, TZ: 'UTC',
    NEXT_TELEMETRY_DISABLED: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test User', GIT_AUTHOR_EMAIL: 'tester@example.test',
    GIT_COMMITTER_NAME: 'Test User', GIT_COMMITTER_EMAIL: 'tester@example.test',
  };
  const clean = () => rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  return { home, env, clean };
}

export function testDatabase() {
  const env = process.env;
  assert.ok(['localhost', '127.0.0.1', '::1'].includes(env.WEACON_DB_HOST), 'Set a loopback WEACON_DB_HOST');
  assert.match(env.WEACON_DB_DATABASE || '', /^[a-zA-Z0-9_]+_test$/, 'Use a disposable database ending in _test');
  assert.ok(env.WEACON_DB_USER && env.WEACON_DB_PASSWORD);
  return {
    WEACON_DB_HOST: env.WEACON_DB_HOST, WEACON_DB_PORT: env.WEACON_DB_PORT || '3306',
    WEACON_DB_USER: env.WEACON_DB_USER, WEACON_DB_PASSWORD: env.WEACON_DB_PASSWORD,
    WEACON_DB_DATABASE: env.WEACON_DB_DATABASE, WEACON_DB_ALLOW_PUBLIC_KEY_RETRIEVAL: '1',
  };
}

export function startServer(args, env, cwd) {
  const child = spawn(process.execPath, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const done = once(child, 'exit');
  let logs = '';
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.on('data', chunk => { logs = (logs + String(chunk)).slice(-12_000); });
  }
  return {
    async ready(url) {
      await until('HTTP service', async () => {
        if (child.exitCode !== null) throw new Error('Server exited before becoming ready. ' + logs.slice(-800));
        return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) }).then(r => r.ok).catch(() => false);
      }, 45_000);
    },
    async stop() {
      if (child.exitCode === null) child.kill();
      const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
      try { await done; } finally { clearTimeout(timer); }
    },
    logs: () => logs,
  };
}
