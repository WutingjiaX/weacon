import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codexAppServerForHome, shutdownAllCodexAppServers, shutdownCodexAppServersForTask } from '../dist/codex-app-server.js';
import { traexAppServerForHome, shutdownAllTraexAppServers, shutdownTraexAppServersForTask, traexProcessEnv } from '../dist/traex-app-server.js';
import { claudeProcessEnv } from '../dist/actions/tasks.js';
import { clearTaskContexts, resolveTaskContext } from '../dist/task-context.js';

test('concurrent Chats in one Task receive isolated broker identities from real child processes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-context-'));
  const saved = { PATH: process.env.PATH, WEACON_AGENT_LOCAL_URL: process.env.WEACON_AGENT_LOCAL_URL, WEACON_AUTH: process.env.WEACON_AUTH };
  t.after(async () => {
    await Promise.all([shutdownAllCodexAppServers(), shutdownAllTraexAppServers()]);
    clearTaskContexts();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const fakeProvider = `#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = message.method === 'weacon/test/env' ? {
    pid: process.pid, home: process.env.CODEX_HOME || process.env.TRAE_HOME,
    token: process.env.WEACON_TASK_CONTEXT_TOKEN, binding: process.env.WEACON_AUTH
  } : {};
  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
});
`;
  for (const executable of ['codex', 'traex']) fs.writeFileSync(path.join(root, executable), fakeProvider, { mode: 0o700 });
  process.env.PATH = `${root}${path.delimiter}${saved.PATH}`;
  process.env.WEACON_AGENT_LOCAL_URL = 'http://127.0.0.1:1';
  process.env.WEACON_AUTH = 'binding-must-not-enter-child';
  for (const [provider, factory, shutdownTask] of [
    ['codex', codexAppServerForHome, shutdownCodexAppServersForTask],
    ['traex', traexAppServerForHome, shutdownTraexAppServersForTask],
  ]) {
    const home = path.join(root, provider + '-home');
    const a = factory(home, 'same-task', 'a'), b = factory(home, 'same-task', 'b');
    const otherTask = factory(home, 'other-task', 'c');
    assert.equal(a, factory(home, 'same-task', 'a'));
    assert.notEqual(a, b);
    const [envA, envB, envC] = await Promise.all([a, b, otherTask].map((manager) => manager.request('weacon/test/env')));
    assert.notEqual(envA.pid, envB.pid);
    assert.equal(envA.home, envB.home, 'native session storage remains in the same Task home');
    assert.deepEqual(resolveTaskContext(envA.token), { taskId: 'same-task', provider, chatId: 'a' });
    assert.deepEqual(resolveTaskContext(envB.token), { taskId: 'same-task', provider, chatId: 'b' });
    assert.equal(envA.binding, undefined);
    assert.equal(envB.binding, undefined);
    await shutdownTask('same-task');
    assert.equal(a.child, null);
    assert.equal(b.child, null);
    assert.equal((await otherTask.request('weacon/test/env')).pid, envC.pid, 'Task cleanup cannot terminate another Task');
  }
  for (const [provider, makeEnv] of [['claude-code', claudeProcessEnv], ['traex', traexProcessEnv]]) {
    const env = makeEnv(root, 'same-task', 'source-chat');
    assert.deepEqual(resolveTaskContext(env.WEACON_TASK_CONTEXT_TOKEN), { taskId: 'same-task', provider, chatId: 'source-chat' });
    assert.equal(env.WEACON_AUTH, undefined);
  }
});

test('idle app-server reclamation keeps subscribed or running Chats alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const manager = codexAppServerForHome('/unused-idle-test', 'idle-task', 'chat');
  manager.child = {};
  let stops = 0;
  manager.shutdown = async () => { stops++; manager.child = null; };
  const unsubscribe = manager.subscribe(() => {});
  manager.scheduleIdleShutdown();
  t.mock.timers.tick(5 * 60_000);
  assert.equal(stops, 0);
  manager.activeTurns.set('thread', 'turn');
  unsubscribe();
  t.mock.timers.tick(5 * 60_000);
  assert.equal(stops, 0);
  manager.activeTurns.clear();
  manager.pendingUserInputs.set('question', {});
  manager.scheduleIdleShutdown();
  t.mock.timers.tick(5 * 60_000);
  assert.equal(stops, 0);
  manager.pendingUserInputs.clear();
  manager.scheduleIdleShutdown();
  t.mock.timers.tick(5 * 60_000);
  await Promise.resolve();
  assert.equal(stops, 1);
  await shutdownCodexAppServersForTask('idle-task');
});
