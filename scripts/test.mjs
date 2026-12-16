import { realpathSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// macOS aliases /var and /tmp. Canonical, short paths also fit AF_UNIX.
const temp = realpathSync(process.platform === 'darwin' ? '/tmp' : tmpdir());
const root = fileURLToPath(new URL('../', import.meta.url));
const packages = { 'weacon-agent': 'test', 'weacon-cli': 'test', platform: 'bin', dashboard: 'bin', 'weacon-mac': 'test', '.': 'tests' };
const selected = process.argv.slice(2);
if (selected.some(name => !Object.hasOwn(packages, name))) throw new Error('Expected workspace package name');
const build = spawnSync('pnpm', ['run', 'build:agent'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);
for (const [workspace, dir] of Object.entries(packages)) {
  if (selected.length && !selected.includes(workspace)) continue;
  const cwd = resolve(root, workspace);
  const tests = readdirSync(join(cwd, dir)).filter(file => file.endsWith('.test.mjs')).sort().map(file => join(dir, file));
  if (!tests.length) continue;
  console.log('\n## ' + workspace);
  // Keep child scratch files inside the same disposable tree as HOME.
  const scratch = mkdtempSync(join(temp, 'w-'));
  try {
    const home = join(scratch, 'home');
    mkdirSync(home, { mode: 0o700 });
    const env = {
      HOME: home, PATH: process.env.PATH, LANG: 'en_US.UTF-8',
      TMPDIR: scratch, TMUX_TMPDIR: home, TERM: 'xterm-256color', SHELL: '/bin/sh', NEXT_TELEMETRY_DISABLED: '1',
      GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test User', GIT_AUTHOR_EMAIL: 'tester@example.test',
      GIT_COMMITTER_NAME: 'Test User', GIT_COMMITTER_EMAIL: 'tester@example.test',
    };
    const result = spawnSync(process.execPath, ['--test', '--test-concurrency=4', '--test-timeout=120000', ...tests], { cwd, env, stdio: 'inherit' });
    if (result.status !== 0) process.exitCode = 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
