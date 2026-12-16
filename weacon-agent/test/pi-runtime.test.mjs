import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { ensurePiRuntimeReady, resetPiRuntimePrewarmForTests, stopPiProcessTree } from '../dist/actions/pi-runtime.js';
import { listActivePiChatIds, taskChatSendPi } from '../dist/actions/pi-chat.js';

function isolatedPi(t, body) {
  const previous = {
    home: process.env.HOME,
    path: process.env.PATH,
    piDir: process.env.PI_CODING_AGENT_DIR,
    log: process.env.WEACON_PI_PREWARM_TEST_LOG,
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-prewarm-'));
  const bin = path.join(home, 'bin');
  const log = path.join(home, 'prewarm.log');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi'), `#!/usr/bin/env node\n${body}\n`);
  fs.chmodSync(path.join(bin, 'pi'), 0o755);
  process.env.HOME = home;
  process.env.PATH = `${bin}:${previous.path ?? ''}`;
  process.env.WEACON_PI_PREWARM_TEST_LOG = log;
  delete process.env.PI_CODING_AGENT_DIR;
  resetPiRuntimePrewarmForTests();
  t.after(() => {
    resetPiRuntimePrewarmForTests();
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.path === undefined) delete process.env.PATH; else process.env.PATH = previous.path;
    if (previous.piDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.piDir;
    if (previous.log === undefined) delete process.env.WEACON_PI_PREWARM_TEST_LOG; else process.env.WEACON_PI_PREWARM_TEST_LOG = previous.log;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, log };
}

const SUCCESSFUL_PI = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  process.stdout.write('1.0.0\n');
  process.exit(0);
}
fs.appendFileSync(process.env.WEACON_PI_PREWARM_TEST_LOG, 'start\n');
const packageDir = path.join(process.env.PI_CODING_AGENT_DIR, 'npm', 'node_modules', 'pi-mcp-adapter');
fs.mkdirSync(packageDir, { recursive: true });
fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'pi-mcp-adapter', version: '1.0.0' }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') process.stdout.write(JSON.stringify({ type: 'response', id: command.id, success: true, data: {} }) + '\n');
});
process.on('SIGTERM', () => process.exit(0));
`;

function runPrewarmProcess(taskId, env) {
  const moduleUrl = new URL('../dist/actions/pi-runtime.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { ensurePiRuntimeReady } = await import(${JSON.stringify(moduleUrl)});
    await ensurePiRuntimeReady(${JSON.stringify(taskId)});
  `], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `prewarm child exited ${code}`)));
  });
}

test('concurrent tasks share one successful global Pi prewarm', async (t) => {
  const { home, log } = isolatedPi(t, SUCCESSFUL_PI);
  const globalHome = path.join(home, '.pi', 'agent');
  fs.mkdirSync(globalHome, { recursive: true });
  fs.writeFileSync(path.join(globalHome, 'settings.json'), JSON.stringify({ packages: ['npm:pi-mcp-adapter'] }));

  const [first, second] = await Promise.all([
    ensurePiRuntimeReady('task-one'),
    ensurePiRuntimeReady('task-two'),
  ]);

  assert.equal(fs.readFileSync(log, 'utf8'), 'start\n');
  assert.equal(fs.realpathSync(path.join(first, 'npm')), path.join(globalHome, 'npm'));
  assert.equal(fs.realpathSync(path.join(second, 'npm')), path.join(globalHome, 'npm'));

  resetPiRuntimePrewarmForTests();
  const third = await ensurePiRuntimeReady('task-three');
  assert.equal(fs.readFileSync(log, 'utf8'), 'start\n');
  assert.equal(fs.realpathSync(path.join(third, 'npm')), path.join(globalHome, 'npm'));

  fs.writeFileSync(path.join(globalHome, 'settings.json'), JSON.stringify({ packages: ['npm:pi-mcp-adapter'], quietStartup: true }));
  await ensurePiRuntimeReady('task-four');
  assert.equal(fs.readFileSync(log, 'utf8'), 'start\nstart\n');
});

test('separate Agent processes serialize the same global Pi prewarm', async (t) => {
  const { home, log } = isolatedPi(t, SUCCESSFUL_PI);
  const globalHome = path.join(home, '.pi', 'agent');
  fs.mkdirSync(globalHome, { recursive: true });
  fs.writeFileSync(path.join(globalHome, 'settings.json'), JSON.stringify({ packages: ['npm:pi-mcp-adapter'] }));

  await Promise.all([
    runPrewarmProcess('process-task-one', process.env),
    runPrewarmProcess('process-task-two', process.env),
  ]);

  assert.equal(fs.readFileSync(log, 'utf8'), 'start\n');
  assert.equal(fs.realpathSync(path.join(home, '.weacon', 'tasks', 'process-task-one', 'sessions', 'pi', 'npm')), path.join(globalHome, 'npm'));
  assert.equal(fs.realpathSync(path.join(home, '.weacon', 'tasks', 'process-task-two', 'sessions', 'pi', 'npm')), path.join(globalHome, 'npm'));
});

test('failed global Pi prewarm preserves an existing task-local dependency store', async (t) => {
  const { home } = isolatedPi(t, String.raw`
if (process.argv.includes('--version')) {
  process.stdout.write('1.0.0\n');
  process.exit(0);
}
process.stderr.write('bootstrap failed\n');
process.exit(1);
`);
  const taskNpm = path.join(home, '.weacon', 'tasks', 'task-local', 'sessions', 'pi', 'npm');
  fs.mkdirSync(path.join(taskNpm, 'node_modules', 'working-extension'), { recursive: true });

  await assert.rejects(ensurePiRuntimeReady('task-local'), /bootstrap failed|exited with code 1/);

  assert.ok(fs.statSync(path.join(taskNpm, 'node_modules', 'working-extension')).isDirectory());
  assert.equal(fs.existsSync(`${taskNpm}.task-backup`), false);
});

test('a stop command cancels a turn waiting for Pi prewarm', async (t) => {
  const { home, log } = isolatedPi(t, String.raw`
import fs from 'node:fs';
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  process.stdout.write('1.0.0\n');
  process.exit(0);
}
fs.appendFileSync(process.env.WEACON_PI_PREWARM_TEST_LOG, 'prewarm\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: 'response', id: command.id, success: true, data: {} }) + '\n');
  }, 150);
});
process.on('SIGTERM', () => process.exit(0));
`);
  const taskId = 'task-stop-prewarm';
  const chatId = 'chat-stop-prewarm';
  const sessionId = '77777777-7777-4777-8777-777777777777';
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });

  const turn = taskChatSendPi({ taskId, chatId, sessionId, text: 'hello' });
  const deadline = Date.now() + 2_000;
  while (!listActivePiChatIds().includes(chatId) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  const stopped = await taskChatSendPi({ operation: 'command', command: 'stop', taskId, chatId, sessionId });
  const result = await turn;

  assert.equal(stopped.result.interrupted, true);
  assert.equal(result.ok, false);
  assert.match(result.error, /终止/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'prewarm\n');
  assert.equal(listActivePiChatIds().includes(chatId), false);
});

test('Pi process-tree shutdown also terminates spawned dependency workers', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX process groups only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-tree-'));
  const pidFile = path.join(root, 'worker.pid');
  const parent = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(worker.pid));
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: 'ignore' });
  t.after(() => {
    try { process.kill(-parent.pid, 'SIGKILL'); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  const deadline = Date.now() + 3_000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(pidFile), true);
  const workerPid = Number(fs.readFileSync(pidFile, 'utf8'));

  stopPiProcessTree(parent);
  await new Promise((resolve) => parent.once('close', resolve));
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.throws(() => process.kill(workerPid, 0));
});
