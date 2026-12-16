import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createClaudeTurnReporter } from '../dist/actions/claude-turn-reporter.js';

test('a real ENOENT followed by close preserves one specific undelivered failure', async () => {
  const reports = [];
  const reporter = createClaudeTurnReporter(async (stage, payload) => { reports.push({ stage, payload }); return true; });
  const child = spawn('/weacon-nonexistent-claude', []);
  if (child.pid !== undefined) reporter.spawned();
  child.on('error', (error) => void reporter.report('chat-failed', { error: error.message, sessionExists: false }));
  child.on('close', (code) => void reporter.report('chat-failed', { error: `claude exited with code ${code}` }));
  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(reports.length, 1);
  assert.match(reports[0].payload.error, /ENOENT/);
  assert.equal(reports[0].payload.inputNotDelivered, true);
  assert.equal(reports[0].payload.sessionExists, false);
});

test('successfully created process failures are consumed, including immediate exits', async () => {
  const reports = [];
  const reporter = createClaudeTurnReporter(async (stage, payload) => { reports.push({ stage, payload }); return true; });
  const child = spawn(process.execPath, ['-e', 'process.exit(1)']);
  assert.ok(child.pid);
  reporter.spawned();
  const [code] = await once(child, 'close');
  await reporter.report('chat-failed', { error: `claude exited with code ${code}` });
  assert.equal(reports[0].payload.inputNotDelivered, undefined);
  assert.equal(await reporter.report('chat-done', { ok: true }), false);
});

test('pre-spawn setup failures are recoverable but an explicit stop never is', async () => {
  for (const interrupted of [false, true]) {
    const reports = [];
    const reporter = createClaudeTurnReporter(async (_stage, payload) => { reports.push(payload); return true; });
    await reporter.report('started', { text: 'original prompt' });
    await reporter.report('chat-failed', { error: 'setup failed', interrupted });
    await reporter.report('progress', { text: 'late data' });
    assert.equal(reports.length, 2);
    assert.equal(reports[1].inputNotDelivered, interrupted ? undefined : true);
  }
});

test('the actual Claude action reports ENOENT once and releases its active turn', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-startup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'empty-bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', 'startup-test', 'worktree'), { recursive: true });
  const script = `
    import { configureWsCallbackTransport } from ${JSON.stringify(new URL('../dist/callback.js', import.meta.url).href)};
    import { taskChatSend, listActiveChatIds } from ${JSON.stringify(new URL('../dist/actions/tasks.js', import.meta.url).href)};
    const reports = [];
    configureWsCallbackTransport(async body => { reports.push(body); return true; });
    const result = await taskChatSend({ taskId:'startup-test', chatId:'startup-chat',
      sessionId:'11111111-1111-4111-8111-111111111111', text:'keep original prompt' }, 'startup-action');
    const deadline = Date.now() + 5000;
    while ((!reports.some(body => body.type === 'chat-failed') || listActiveChatIds().includes('startup-chat')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await new Promise(resolve => setTimeout(resolve, 30));
    console.log('RESULT:' + JSON.stringify({result,reports,active:listActiveChatIds()}));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, HOME: home, PATH: bin, WEACON_URL: 'http://fixture.invalid',
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), WEACON_CLAUDE_CONFIG_DIR: path.join(home, '.claude') }, timeout: 10_000,
  });
  const result = JSON.parse(stdout.split('\n').find((line) => line.startsWith('RESULT:')).slice(7));
  assert.equal(result.result.ok, true);
  const terminal = result.reports.filter((report) => ['chat-done', 'chat-failed'].includes(report.type));
  assert.equal(terminal.length, 1);
  assert.match(terminal[0].payload.error, /spawn claude ENOENT/);
  assert.equal(terminal[0].payload.inputNotDelivered, true);
  assert.equal(terminal[0].payload.sessionExists, false);
  assert.equal(result.active.includes('startup-chat'), false);
});
