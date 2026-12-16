import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
function invoke(args, env, cwd, detached = false) {
  const child = spawn(process.execPath, [cli, ...args], { env, cwd, detached, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const result = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
  return { child, result };
}
function fixture(t, source) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-forward-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const executable = path.join(home, 'weacon-agent');
  const install = body => fs.writeFileSync(executable, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  install(source);
  return { home, executable, install, env: { ...process.env, HOME: home, PATH: home,
    WEACON_TASK_CONTEXT_TOKEN: 'opaque-context', WEACON_URL: 'https://example.test/weacon' } };
}

test('business entries forward raw future flags, delimiters, environment, cwd and stdin without lifecycle side effects', async t => {
  const f = fixture(t, `let input = ''; process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => console.log(JSON.stringify({ args: process.argv.slice(2), input,
  cwd: process.cwd(), context: process.env.WEACON_TASK_CONTEXT_TOKEN, url: process.env.WEACON_URL })));`);
  for (const command of ['download-session', 'plugin', 'schedule', 'agent-config']) {
    const args = [command, 'future-operation', '--future-option', 'a b;$(false)', '--json', '--version', '--', '--literal', '--json'];
    const invocation = invoke(args, f.env, f.home);
    invocation.child.stdin.end('literal $input\nsecond line\n');
    const result = await invocation.result;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { args, input: 'literal $input\nsecond line\n',
      cwd: f.home, context: 'opaque-context', url: f.env.WEACON_URL });
    assert.equal(fs.existsSync(path.join(f.home, '.weacon')), false);
  }
});

test('Agent owns help, JSON stdout, stderr and all business exit codes', async t => {
  const f = fixture(t, `console.log(JSON.stringify({ args: process.argv.slice(2) }));
console.error('Agent diagnostic'); process.exit(Number(process.argv[3]) || 0);`);
  for (const code of [0, 1, 2, 7, 130]) {
    const result = await invoke(['download-session', String(code), '--json'], f.env, f.home).result;
    assert.equal(result.code, code);
    assert.deepEqual(JSON.parse(result.stdout), { args: ['download-session', String(code), '--json'] });
    assert.equal(result.stderr, 'Agent diagnostic\n');
  }
  for (const args of [['schedule', 'trigger', '--help'], ['plugin', 'install', '--help'], ['download-session', '--help']]) {
    const result = await invoke(args, f.env, f.home).result;
    assert.deepEqual(JSON.parse(result.stdout), { args });
  }
  const interval = ['schedule', 'create', '--name', 'Interval check', '--prompt', 'Check release',
    '--interval', '10', '--start-at', 'now', '--end-at', '2099-09-05 18:30', '--json'];
  const forwarded = await invoke(interval, f.env, f.home).result;
  assert.equal(forwarded.code, 0);
  assert.deepEqual(JSON.parse(forwarded.stdout), { args: interval });
  f.install(`console.error("error: unknown command 'download-session'"); process.exit(7);`);
  const old = await invoke(['download-session', '--session-id', 'native'], f.env, f.home).result;
  assert.equal(old.code, 7);
  assert.equal(old.stderr, "error: unknown command 'download-session'\n");
  fs.unlinkSync(f.executable);
  const missing = await invoke(['plugin', 'status'], f.env, f.home).result;
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /weacon-agent is not installed/);
  assert.equal(fs.existsSync(path.join(f.home, '.weacon')), false);
});

for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`forwards ${signal} to the Agent and waits for its cleanup`, { timeout: 10_000 }, async t => {
    const f = fixture(t, `process.on('${signal}', () => {
console.log(JSON.stringify({ cleaned: true })); process.exit(${expected});
}); console.log('ready'); setInterval(() => {}, 1000);`);
    const invocation = invoke(['download-session'], f.env, f.home);
    await new Promise((resolve, reject) => {
      invocation.child.once('close', () => reject(new Error('forwarder exited before Agent readiness')));
      invocation.child.stdout.once('data', resolve);
    });
    invocation.child.kill(signal);
    const result = await invocation.result;
    assert.equal(result.code, expected, result.stderr);
    assert.equal(result.signal, null);
    assert.equal(JSON.parse(result.stdout.trim().split('\n').at(-1)).cleaned, true);
  });
}

test('preserves exit codes when the Agent itself exits from a signal', async t => {
  const f = fixture(t, "process.kill(process.pid, 'SIGTERM');");
  const result = await invoke(['plugin', 'status'], f.env, f.home).result;
  assert.equal(result.code, 143);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`foreground group ${signal} reaches Agent once and permits asynchronous cleanup`, {
    skip: process.platform === 'win32', timeout: 10_000,
  }, async t => {
    const f = fixture(t, `process.once('${signal}', () => setTimeout(() => {
console.log('cleanup-complete'); process.exit(${code});
}, 150)); console.log('ready'); setInterval(() => {}, 1000);`);
    for (let n = 0; n < 3; n++) {
      const invocation = invoke(['download-session'], f.env, f.home, true);
      await new Promise((resolve, reject) => {
        invocation.child.once('close', () => reject(new Error('Agent exited before readiness')));
        invocation.child.stdout.once('data', resolve);
      });
      process.kill(-invocation.child.pid, signal);
      const result = await invocation.result;
      assert.equal(result.code, code, result.stderr);
      assert.match(result.stdout, /cleanup-complete/);
    }
  });
}
