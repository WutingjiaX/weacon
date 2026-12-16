import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// A new socket-only database in a mode-0700 directory. Never read the
// developer's MySQL options, run migrations on their database or open TCP.
const cwd = fileURLToPath(new URL('../platform/', import.meta.url));
const server = process.env.WEACON_TEST_MYSQLD || 'mysqld';
const version = spawnSync(server, ['--no-defaults', '--version'], { encoding: 'utf8' });
if (version.status !== 0 || !/\b8\.\d+\./.test(version.stdout)) {
  throw new Error('Install MySQL 8 and put mysqld on PATH or set WEACON_TEST_MYSQLD');
}
const dir = mkdtempSync('/tmp/weacon-db-');
const socket = dir + '/mysql.sock';
const env = {
  PATH: process.env.PATH, HOME: realpathSync(dir), TMPDIR: realpathSync('/tmp'),
  LANG: 'en_US.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  WEACON_TEST_SOCKET: socket, WEACON_SESSION_SECRET: randomBytes(32).toString('hex'),
  WEACON_BOT_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
};
const args = ['--no-defaults', '--datadir=' + dir + '/data', '--skip-networking', '--mysqlx=OFF',
  '--socket=' + socket, '--pid-file=' + dir + '/mysql.pid', '--log-error=' + dir + '/mysql.log',
  '--secure-file-priv=NULL', '--default-time-zone=+00:00', '--skip-log-bin', '--performance-schema=OFF', '--innodb-buffer-pool-size=64M',
  ...(process.getuid?.() === 0 ? ['--user=root'] : [])];
let daemon, stopped, runner;
function interrupt() { runner?.kill(); daemon?.kill(); }
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
  const init = spawnSync(server, [...args, '--initialize-insecure'], { env, stdio: 'inherit', timeout: 120_000 });
  if (init.status !== 0) throw new Error('MySQL initialization failed');
  daemon = spawn(server, args, { env, stdio: 'inherit' });
  stopped = once(daemon, 'exit');
  for (let n = 0; n < 300 && !existsSync(socket) && daemon.exitCode === null; n++) await delay(100);
  if (!existsSync(socket)) throw new Error('MySQL did not start');
  const tests = readdirSync(cwd + 'bin').filter(name => (name.endsWith('.test.mjs') || name.endsWith('.mysql.mjs')) &&
    readFileSync(cwd + 'bin/' + name, 'utf8').includes('./test-socket.mjs')).map(name => 'bin/' + name);
  if (!tests.length) throw new Error('No SQL tests found');
  runner = spawn(process.execPath, ['--test', '--test-concurrency=2', '--test-timeout=120000', ...tests],
    { cwd, env, stdio: 'inherit' });
  const [code] = await once(runner, 'exit');
  process.exitCode = code ?? 1;
} catch (error) {
  if (existsSync(dir + '/mysql.log')) console.error(readFileSync(dir + '/mysql.log', 'utf8').slice(-2000));
  throw error;
} finally {
  if (daemon && daemon.exitCode === null) daemon.kill();
  if (stopped) await stopped;
  rmSync(dir, { recursive: true, force: true });
}
