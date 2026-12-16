import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startControlServer } from '../dist/control.js';
import { Supervisor } from '../dist/supervisor.js';
import { restartStatus, writeRestartReceipt } from '../dist/restart.js';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('restart is acknowledged after handoff and excludes duplicate/update/shutdown operations', async (t) => {
  let prepared = 0;
  let committed = 0;
  const control = await startControlServer({}, {}, 0, async () => {
    prepared++;
    return { commit: () => { committed++; }, cancel: () => {} };
  });
  t.after(() => control.close());
  const url = `http://127.0.0.1:${control.port}`;
  const request = (route, body) => fetch(`${url}/${route}`, { method: 'POST', body: JSON.stringify(body) });
  assert.deepEqual((await fetch(`${url}/health`).then((r) => r.json())).capabilities,
    ['restart-stack', 'restart-status', 'restart-update-codex']);
  assert.equal((await request('restart', { actionId: '../bad' })).status, 400);
  assert.equal((await request('restart', { actionId: 'same' })).status, 200);
  assert.equal((await request('restart', { actionId: 'same' })).status, 200);
  assert.equal((await request('restart', { actionId: 'other' })).status, 409);
  assert.equal((await request('shutdown', {})).status, 409);
  assert.equal((await request('update', { weaconUrl: 'https://test', auth: 'secret', targetVersion: '1.0.0' })).status, 409);
  assert.equal(prepared, 1);
  assert.equal(committed, 1);
});

test('a failed handoff keeps the old stack available for retry', async (t) => {
  let attempts = 0;
  const control = await startControlServer({}, {}, 0, async () => {
    if (++attempts === 1) throw new Error('worker unavailable');
    return { commit: () => {}, cancel: () => {} };
  });
  t.after(() => control.close());
  const request = () => fetch(`http://127.0.0.1:${control.port}/restart`, { method: 'POST', body: JSON.stringify({ actionId: 'retry' }) });
  assert.equal((await request()).status, 500);
  assert.equal((await request()).status, 200);
});

test('a replayed receipt does not hold the new CLI lifecycle lock', async (t) => {
  const ids = [];
  const control = await startControlServer({}, {}, 0, async (id) => {
    ids.push(id);
    return { duplicate: id === 'old', commit: async () => {}, cancel: () => {} };
  });
  t.after(() => control.close());
  for (const actionId of ['old', 'new']) {
    const response = await fetch(`http://127.0.0.1:${control.port}/restart`, { method: 'POST', body: JSON.stringify({ actionId }) });
    assert.equal(response.status, 200);
  }
  assert.deepEqual(ids, ['old', 'new']);
});

test('restart snapshot preserves the latest connection and passthrough flags', () => {
  const supervisor = new Supervisor({ weaconUrl: 'https://old', port: 41888, cloudIde: true, agentArgs: ['--ws', '--advertise-ip', '10.0.0.134', '--auth=old', '--custom', 'value'] });
  supervisor.updateAgentConnection('https://new/weacon/', 'new-secret');
  assert.deepEqual(supervisor.restartSnapshot().args, [
    '--port', '41888', '--weacon-url', 'https://new/weacon', '--cloud-ide', '--', '--ws', '--advertise-ip', '10.0.0.134', '--custom', 'value', '--auth', 'new-secret',
  ]);
  assert.ok(!supervisor.restartSnapshot().args.includes('--agent-version'));
});

test('manual reconnect retires an abandoned receipt but preserves live workers and completed receipts', () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-receipt-'));
  process.env.HOME = home;
  try {
    const receipt = { actionId: 'abandoned', status: 'restarting', fromDaemonPid: 2147483647 };
    writeRestartReceipt({ ...receipt, workerPid: process.pid });
    assert.equal(restartStatus('abandoned', 10, 10).status, 'restarting');
    writeRestartReceipt(receipt);
    assert.equal(restartStatus('abandoned', 10, 10).status, 'failed');
    writeRestartReceipt({ ...receipt, status: 'done', toDaemonPid: process.pid });
    assert.equal(restartStatus('abandoned', 10, 10).current, true);
    assert.equal(restartStatus('abandoned', undefined, undefined).current, false);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

async function waitUntil(check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error('timed out waiting for restart');
}

async function createStack(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-restart-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const history = path.join(home, 'agents.jsonl');
  const fake = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const root = path.join(process.env.HOME, '.weacon');
fs.mkdirSync(root, { recursive: true });
fs.appendFileSync(path.join(process.env.HOME, 'agents.jsonl'), JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2), control: process.env.WEACON_CLI_CONTROL_URL, auth: process.env.WEACON_AUTH }) + '\\n');
console.log('[weacon-agent] restart-test-log-line');
if (process.env.WEACON_AUTH) {
  const key = process.env.WEACON_AUTH;
  process.stdout.write(key.slice(0, 9));
  setTimeout(() => process.stdout.write(key.slice(9) + '\\n'), 12);
  console.error('stderr credential fixture ' + key);
}
const server = http.createServer((req, res) => { res.end('{"ok":true}'); });
server.listen(0, '127.0.0.1', () => {
  const status = (state) => fs.writeFileSync(path.join(root, 'weacon-agent-connection.json'), JSON.stringify({ state, agentPid: process.pid, transport: process.argv.includes('--ws') ? 'reverse-ws' : process.argv.includes('--local-device') ? 'reverse-sse' : 'direct-http', updatedAt: new Date().toISOString() }));
  status('connecting');
  setTimeout(() => status('visible'), 3_000);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;
  fs.writeFileSync(path.join(bin, 'weacon-agent'), fake, { mode: 0o755 });
  const env = { ...process.env, WEACON_NPM_REGISTRY: 'https://registry.example.test', HOME: home, PATH: `${bin}:${process.env.PATH}` };
  delete env.WEACON_AUTH;
  const readPid = () => {
    try { return Number(fs.readFileSync(path.join(home, '.weacon', 'weacon-cli.pid'), 'utf8')); }
    catch { return null; }
  };
  const readHistory = () => fs.existsSync(history) ? fs.readFileSync(history, 'utf8').trim().split('\n').map(JSON.parse) : [];
  t.after(async () => {
    try { await exec(process.execPath, [entry, 'stop', '--timeout', '3000'], { env, timeout: 8_000 }); } catch { /* best effort */ }
    for (const agent of readHistory()) { try { process.kill(-agent.pid, 'SIGKILL'); } catch { /* exited */ } }
    const pid = readPid();
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, env, readPid, readHistory };
}

for (const flags of [['--cloud-ide', '--ws'], ['--local-device']]) {
  test(`full stack restart changes both PIDs and preserves ${flags.join(' ')}`, { timeout: 40_000 }, async (t) => {
    const { home, env, readPid, readHistory } = await createStack(t);
    const ownFlags = flags.filter((flag) => flag !== '--local-device');
    const agentFlags = flags.filter((flag) => flag === '--local-device');
    const launchDirectory = path.join(home, 'temporary-task');
    fs.mkdirSync(launchDirectory);
    await exec(process.execPath, [entry, 'start', '--control-port', '0', '--port', '0', '-b', 'https://example.test/weacon', '--advertise-ip', '10.0.0.134', ...ownFlags, '--auth', 'test-secret', ...agentFlags], { env, cwd: launchDirectory, timeout: 10_000 });
    fs.rmdirSync(launchDirectory);
    const originalPid = readPid();
    const original = readHistory()[0];
    assert.equal(original.cwd, fs.realpathSync(path.join(home, '.weacon')));
    assert.equal(original.args[original.args.indexOf('--advertise-ip') + 1], '10.0.0.134');
    const result = await fetch(`${original.control}/restart`, { method: 'POST', body: JSON.stringify({ actionId: 'restart-once' }) });
    assert.equal(result.status, 200);
    const next = await waitUntil(() => readHistory()[1]);
    assert.equal(next.cwd, original.cwd);
    assert.notEqual(next.pid, original.pid);
    assert.notEqual(readPid(), originalPid);
    assert.deepEqual(next.args, original.args);
    assert.ok(next.args.includes('test-secret'));
    await waitUntil(() => {
      const receipt = JSON.parse(fs.readFileSync(path.join(home, '.weacon/restarts/restart-once.json'), 'utf8'));
      return receipt.status === 'done';
    });
    const readReceipt = (agentPid) => fetch(`${next.control}/restart-status`, {
      method: 'POST', body: JSON.stringify({ actionId: 'restart-once', agentPid }),
    }).then((r) => r.json());
    const proof = (await readReceipt(next.pid)).receipt;
    assert.equal(proof.current, true);
    assert.equal(proof.fromDaemonPid, originalPid);
    assert.equal(proof.toDaemonPid, readPid());
    assert.equal((await readReceipt(1)).receipt.current, false);
    // Simulate an old reverse-channel action replaying into the NEW CLI.
    assert.equal((await fetch(`${next.control}/restart`, { method: 'POST', body: JSON.stringify({ actionId: 'restart-once' }) })).status, 200);
    await delay(1_800);
    assert.equal(readHistory().length, 2);
    assert.equal(fs.readFileSync(path.join(home, '.weacon/restarts/restart-once.json'), 'utf8').includes('test-secret'), false);
    const log = fs.readFileSync(path.join(home, '.weacon/weacon-cli.log'), 'utf8');
    assert.equal(log.split('restart-test-log-line').length - 1, 2, 'the launcher must not replay daemon log lines into the same log');
    // Replaying an old receipt must not freeze the NEW supervisor's recovery.
    process.kill(next.pid, 'SIGTERM');
    const recovered = await waitUntil(() => readHistory()[2]);
    assert.notEqual(recovered.pid, next.pid);
    assert.equal(recovered.control, next.control);
    assert.deepEqual(recovered.args, original.args);
  });
}

test('worker death before stopping the CLI preserves recovery and releases the lifecycle lock', { skip: process.platform !== 'linux', timeout: 40_000 }, async (t) => {
  const { home, env, readPid, readHistory } = await createStack(t);
  await exec(process.execPath, [entry, 'start', '--port', '0', '--control-port', '0', '-b', 'https://example.test/weacon', '--auth', 'test-secret'], { env, timeout: 10_000 });
  const daemonPid = readPid();
  const original = readHistory()[0];
  const response = await fetch(`${original.control}/restart`, { method: 'POST', body: JSON.stringify({ actionId: 'worker-dies' }) });
  assert.equal(response.status, 200);
  const children = fs.readFileSync(`/proc/${daemonPid}/task/${daemonPid}/children`, 'utf8').trim().split(/\s+/).map(Number);
  const worker = children.find((pid) => {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('/restart-worker.js'); }
    catch { return false; }
  });
  assert.ok(worker);
  await delay(50);
  process.kill(worker, 'SIGKILL');
  await waitUntil(async () => {
    const body = await fetch(`${original.control}/restart-status`, { method: 'POST', body: JSON.stringify({ actionId: 'worker-dies', agentPid: original.pid }) }).then((r) => r.json());
    return body.receipt?.status === 'failed';
  });
  assert.equal(readPid(), daemonPid);
  process.kill(original.pid, 'SIGTERM');
  const recovered = await waitUntil(() => readHistory()[1]);
  assert.equal(recovered.control, original.control);
  const retry = await fetch(`${recovered.control}/restart`, { method: 'POST', body: JSON.stringify({ actionId: 'retry-succeeds' }) });
  assert.equal(retry.status, 200);
  await waitUntil(() => {
    try { return JSON.parse(fs.readFileSync(path.join(home, '.weacon/restarts/retry-succeeds.json'), 'utf8')).status === 'done'; }
    catch { return false; }
  });
  assert.notEqual(readPid(), daemonPid);
});

function configureCodex(home) {
  const codex = path.join(home, 'lib/node_modules/@openai/codex/bin/codex.js');
  const npm = path.join(home, 'bin/npm');
  const versionFile = path.join(home, 'codex-version');
  const failInstall = path.join(home, 'fail-install');
  const failProbe = path.join(home, 'fail-probe');
  const globalRoot = path.join(home, 'lib/node_modules');
  const nodePty = path.join(globalRoot, '@weacon/weacon-agent/node_modules/node-pty');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.mkdirSync(nodePty, { recursive: true });
  fs.writeFileSync(path.join(nodePty, 'index.js'), '');
  fs.writeFileSync(versionFile, '0.162.1');
  fs.writeFileSync(failInstall, '');
  fs.writeFileSync(codex, `#!/usr/bin/env node
const fs = require('node:fs');
const version = fs.readFileSync(${JSON.stringify(versionFile)}, 'utf8');
if (process.argv[2] === '--version') console.log('codex-cli ' + version);
else if (process.argv.slice(2).join(' ') === 'app-server --stdio') {
  const input = require('node:readline').createInterface({ input: process.stdin });
  let acknowledged = false;
  input.on('line', (line) => {
    const request = JSON.parse(line);
    if (request.method === 'initialized') {
      acknowledged = true;
      return;
    }
    if (request.method !== 'initialize') process.exit(1);
    if (fs.existsSync(${JSON.stringify(failProbe)})) {
      console.error('private native diagnostics');
      process.exit(17);
    }
    setTimeout(() => {
      console.log(JSON.stringify({ id: request.id + 1, result: { userAgent: 'unrelated' } }));
      const response = JSON.stringify({ id: request.id, result: { userAgent: 'weacon/' + version + ' (test)' } });
      process.stdout.write(response.slice(0, 10));
      setTimeout(() => console.log(response.slice(10)), 15);
    }, 25);
  });
  input.on('close', () => process.exit(acknowledged ? 0 : 19));
} else process.exit(1);
`, { mode: 0o755 });
  fs.symlinkSync(codex, path.join(home, 'bin/codex'));
  fs.writeFileSync(npm, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.WEACON_AUTH) process.exit(106);
if (args.join(' ') === 'config get prefix') console.log(process.env.HOME);
else if (args[0] === 'view' && args.includes('@openai/codex@latest')) console.log('0.173.0');
else if (args[0] === 'ls' && args.includes('@weacon/weacon-agent')) console.log(JSON.stringify({ dependencies: { '@weacon/weacon-agent': { version: '1.2.3' } } }));
else if (args[0] === 'root' && args.includes('-g')) console.log(${JSON.stringify(globalRoot)});
else if (args[0] === 'install' && args.includes('@openai/codex@0.173.0') && args[args.indexOf('--prefix') + 1] === ${JSON.stringify(home)}) {
  if (fs.existsSync(${JSON.stringify(failInstall)})) process.exit(1);
  fs.writeFileSync(${JSON.stringify(versionFile)}, '0.173.0');
} else process.exit(2);
`, { mode: 0o755 });
  return { versionFile, failInstall, failProbe };
}

test('failed desktop runtime preparation exits before Agent spawn and keeps the binding private', { skip: process.platform === 'win32', timeout: 15_000 }, async (t) => {
  const { home, env, readHistory } = await createStack(t);
  const secret = 'private-binding-for-failed-install';
  fs.writeFileSync(path.join(home, 'bin/npm'), `#!/usr/bin/env node
if (process.env.WEACON_AUTH) process.exit(106);
if (process.argv.slice(2).join(' ') === 'config get prefix') console.log(process.env.HOME);
else if (process.argv[2] === 'ls') console.log('{}');
else if (process.argv[2] === 'install') { console.error('fixture registry unavailable'); process.exit(1); }
else process.exit(2);
`, { mode: 0o700 });
  env.WEACON_AUTH = secret;
  env.WEACON_CLI_PRIVATE_PREFIX = home;
  env.NPM_CONFIG_PREFIX = home;
  await assert.rejects(exec(process.execPath, [entry, 'start', '--port', '0', '--control-port', '0',
    '-b', 'https://weacon.test/weacon', '--ws', '--agent-version', '1.2.3'], { env, timeout: 10_000 }), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /fixture registry unavailable/);
    assert.ok(!error.stdout.includes(secret) && !error.stderr.includes(secret));
    return true;
  });
  assert.deepEqual(readHistory(), []);
  assert.ok(!fs.readFileSync(path.join(home, '.weacon/weacon-cli.log'), 'utf8').includes(secret));
});

test('desktop WS startup, update and restart-worker preserve private environment credentials', { skip: process.platform === 'win32', timeout: 45_000 }, async (t) => {
  const { home, env, readPid, readHistory } = await createStack(t);
  const { failInstall } = configureCodex(home);
  fs.unlinkSync(failInstall);
  env.WEACON_AUTH = 'private-initial-test-binding';
  env.WEACON_CLI_PRIVATE_PREFIX = home;
  env.NPM_CONFIG_PREFIX = home;
  const updatedKey = 'private-rotated-test-binding';
  const platform = 'https://weacon.test/weacon';
  const launched = await exec(process.execPath, [entry, 'start', '--port', '0', '--control-port', '0', '-b', platform,
    '--ws', '--agent-version', '1.2.3'], { env, timeout: 12_000 });
  const initial = readHistory()[0];
  const supervisorPid = readPid();
  assert.equal(initial.auth, env.WEACON_AUTH);
  const update = await fetch(`${initial.control}/update`, { method: 'POST', body: JSON.stringify({
    targetVersion: '1.2.3', weaconUrl: platform, auth: updatedKey, actionId: 'desktop-update',
  }) });
  assert.equal(update.status, 200);
  assert.equal((await update.json()).connectionChanged, true);
  const next = await waitUntil(() => readHistory()[1]);
  assert.equal(readPid(), supervisorPid);
  assert.equal(next.auth, updatedKey);
  assert.equal((await fetch(`${next.control}/restart`, { method: 'POST', body: JSON.stringify({ actionId: 'desktop-restart' }) })).status, 200);
  const restarted = await waitUntil(() => readHistory()[2]);
  assert.notEqual(readPid(), supervisorPid);
  assert.equal(restarted.auth, updatedKey);
  for (const instance of [initial, next, restarted]) {
    assert.ok(instance.args.includes('--ws'));
    assert.ok(!instance.args.includes('--auth') && !instance.args.includes(instance.auth));
  }
  const receiptPath = path.join(home, '.weacon/restarts/desktop-restart.json');
  await waitUntil(() => JSON.parse(fs.readFileSync(receiptPath, 'utf8')).status === 'done');
  const log = fs.readFileSync(path.join(home, '.weacon/weacon-cli.log'), 'utf8');
  for (const output of [launched.stdout, launched.stderr, log, fs.readFileSync(receiptPath, 'utf8')]) {
    assert.ok(!output.includes(env.WEACON_AUTH) && !output.includes(updatedKey));
  }
  assert.match(log, /stderr credential fixture \[REDACTED\]/);
});

test('Codex update failure keeps the old stack and a retry upgrades its PATH installation before restart', { skip: process.platform === 'win32', timeout: 40_000 }, async (t) => {
  const { home, env, readPid, readHistory } = await createStack(t);
  const { versionFile, failInstall } = configureCodex(home);
  fs.writeFileSync(versionFile, '0.173.0-alpha.17');
  await exec(process.execPath, [entry, 'start', '--port', '0', '--control-port', '0', '-b', 'https://example.test/weacon', '--auth', 'test-secret'], { env, timeout: 10_000 });
  const originalPid = readPid();
  const original = readHistory()[0];
  const request = (actionId) => fetch(`${original.control}/restart-with-codex-update`, { method: 'POST', body: JSON.stringify({ actionId }) });
  const receipt = (control, actionId, agentPid) => fetch(`${control}/restart-status`, { method: 'POST', body: JSON.stringify({ actionId, agentPid }) }).then((response) => response.json()).then((body) => body.receipt);
  assert.equal((await request('codex-update-fails')).status, 200);
  const failure = await waitUntil(async () => {
    const result = await receipt(original.control, 'codex-update-fails', original.pid);
    return result?.status === 'failed' && result;
  });
  assert.match(failure.error, /安装 Codex 0\.173\.0 失败/);
  assert.equal(readPid(), originalPid);
  assert.equal(readHistory().length, 1);
  assert.equal(fs.readFileSync(versionFile, 'utf8'), '0.173.0-alpha.17');
  fs.rmSync(failInstall);
  assert.equal((await request('codex-update-retry')).status, 200);
  const next = await waitUntil(() => readHistory()[1]);
  assert.equal(fs.readFileSync(versionFile, 'utf8'), '0.173.0');
  const success = await waitUntil(async () => {
    const result = await receipt(next.control, 'codex-update-retry', next.pid);
    return result?.current && result;
  });
  assert.equal(success.codexVersion, '0.173.0');
});

test('Update Agent checks Codex before installing Agent and reloads a verified app-server even when Agent is current', { skip: process.platform === 'win32', timeout: 30_000 }, async (t) => {
  const { home, env, readPid, readHistory } = await createStack(t);
  const { versionFile, failInstall, failProbe } = configureCodex(home);
  await exec(process.execPath, [entry, 'start', '--port', '0', '--control-port', '0', '-b', 'https://example.test/weacon', '--auth', 'test-secret'], { env, timeout: 10_000 });
  const supervisorPid = readPid();
  const original = readHistory()[0];
  const request = (actionId, sourceInstanceId = 'old') => fetch(`${original.control}/update`, {
    method: 'POST', body: JSON.stringify({ targetVersion: '1.2.3', weaconUrl: 'https://example.test/weacon', auth: 'test-secret', actionId, sourceInstanceId }),
  });
  const status = (actionId) => fetch(`${original.control}/update-status`, {
    method: 'POST', body: JSON.stringify({ actionId }),
  }).then((response) => response.json()).then(({ receipt }) => receipt);
  const failure = await request('failed-update');
  assert.equal(failure.status, 500);
  assert.match((await failure.json()).error, /安装 Codex 0\.173\.0 失败/);
  assert.equal((await status('failed-update')).outcome.ok, false);
  assert.equal(readHistory().length, 1);

  fs.rmSync(failInstall);
  fs.writeFileSync(failProbe, '');
  const probeFailure = await request('failed-probe');
  assert.equal(probeFailure.status, 500);
  const outcome = await probeFailure.json();
  assert.match(outcome.error, /initialize.*退出码 17/);
  assert.doesNotMatch(outcome.error, /private native diagnostics/);
  assert.deepEqual((await status('failed-probe')).outcome, outcome);
  assert.equal(readHistory().length, 1);
  assert.equal(fs.readFileSync(versionFile, 'utf8'), '0.173.0');

  fs.rmSync(failProbe);
  const success = await request('successful-update');
  assert.equal(success.status, 200);
  const verified = await success.json();
  assert.equal(verified.updated, false);
  assert.equal(verified.connectionChanged, false);
  assert.equal(verified.restartRequired, true);
  assert.equal(verified.codexVersion, '0.173.0');
  assert.equal(verified.sourceInstanceId, 'old');
  assert.equal(fs.readFileSync(versionFile, 'utf8'), '0.173.0');
  const next = await waitUntil(() => readHistory()[1]);
  assert.notEqual(next.pid, original.pid);
  assert.equal(readPid(), supervisorPid);
  const receipt = await status('successful-update');
  assert.deepEqual(receipt, { actionId: 'successful-update', targetVersion: '1.2.3', outcome: verified });
  assert.equal(fs.readFileSync(path.join(home, '.weacon/updates/successful-update.json'), 'utf8').includes('test-secret'), false);
  assert.deepEqual(await (await request('successful-update', 'new')).json(), verified);

  fs.writeFileSync(versionFile, '0.174.0-alpha.17');
  const alreadyCurrent = await request('prerelease-update', 'new');
  assert.equal(alreadyCurrent.status, 200);
  const prerelease = await alreadyCurrent.json();
  assert.equal(prerelease.restartRequired, true);
  assert.equal(prerelease.codexVersion, '0.174.0-alpha.17');
  await waitUntil(() => readHistory()[2]);
});

test('a machine without Codex restarts without invoking npm', { skip: process.platform === 'win32', timeout: 30_000 }, async (t) => {
  const { home, env, readHistory } = await createStack(t);
  env.PATH = path.join(home, 'bin');
  fs.symlinkSync(process.execPath, path.join(env.PATH, 'node'));
  await exec(process.execPath, [entry, 'start', '--port', '0', '--control-port', '0', '-b', 'https://example.test/weacon', '--auth', 'test-secret'], { env, timeout: 10_000 });
  const original = readHistory()[0];
  assert.equal((await fetch(`${original.control}/restart-with-codex-update`, { method: 'POST', body: JSON.stringify({ actionId: 'no-codex' }) })).status, 200);
  const next = await waitUntil(() => readHistory()[1]);
  const receipt = await waitUntil(async () => {
    const response = await fetch(`${next.control}/restart-status`, { method: 'POST', body: JSON.stringify({ actionId: 'no-codex', agentPid: next.pid }) });
    const { receipt } = await response.json();
    return receipt?.current && receipt;
  });
  assert.equal(receipt.codexNotInstalled, true);
  assert.equal(receipt.codexVersion, undefined);
});
