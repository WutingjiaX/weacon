import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { publishLocalControl } from '../dist/local-control.js';
import { handleLocalChatsBroker } from '../dist/local-chats/broker.js';
import { drainLocalCompletions } from '../dist/local-chats/completion-queue.js';
import { registerLocator } from '../dist/local-chats/locator.js';
import { antigravityAnswerHash, antigravityTranscriptPath, observeAntigravity } from '../dist/local-chats/native-antigravity.js';
import { wakeLocalChats } from '../dist/local-chats/runtime.js';
import { configureHome, fingerprint, homeKey, localChatsRoot, readLocator, saveLocator } from '../dist/local-chats/store.js';

const helper = fileURLToPath(new URL('../dist/antigravity/local-plugin-hook.js', import.meta.url));
const encode = (...rows) => rows.map(row => JSON.stringify(row) + '\n').join('');
const user = (step, content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: step, content });
const model = (step, content, extra = {}) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: step, content, ...extra });
const successfulStop = { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true };

test('ordinary Antigravity observations recover an exited ACP owner without a new SessionStart', async () => {
  const exited = spawn(process.execPath, ['-e', '']);
  await once(exited, 'exit');
  const time = Date.now();
  const emit = (locator, event, antigravity, offset) => observeAntigravity(locator, {
    event, eventId: randomUUID(), antigravity, observedAt: new Date(time + offset).toISOString(),
  });
  for (const launcherPid of [process.pid, exited.pid]) {
    const locator = { provider: 'antigravity' };
    const runId = randomUUID();
    emit(locator, 'PreInvocation', { kind: 'acp-start', runId, startOffset: 0, launcherPid }, 0);
    emit(locator, 'PreInvocation', { kind: 'native-invocation', initialNumSteps: 5 }, 1);
    emit(locator, 'Stop', { kind: 'native-stop', fullyIdle: true, success: true }, 2);
    emit(locator, 'NativeUpdate', { kind: 'native-idle' }, 3);
    const activity = locator.antigravityActivity;
    if (launcherPid === process.pid) {
      assert.equal(activity.start.runId, runId);
      assert.equal(activity.pending, undefined);
    } else {
      assert.equal(activity.start, undefined);
      assert.equal(activity.lastAcpRunId, runId);
      assert.equal(activity.phase, 'idle');
      assert.equal(activity.pending[0].start.initialNumSteps, 5);
    }
  }
});

test('Antigravity observes original CLI progress and notifies only on a proven, persisted completion', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-agy-progress-'));
  const keys = ['HOME', 'WEACON_URL', 'WEACON_AUTH'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.WEACON_AUTH = 'test-binding';
  const updates = [];
  const ids = { chatId: randomUUID(), taskId: randomUUID(), folderId: randomUUID() };
  const platform = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.end(JSON.stringify({ ok: true, completionNotifications: 1 }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    updates.push(JSON.parse(body));
    res.end(JSON.stringify({ ok: true, ...ids }));
  }).listen(0, '127.0.0.1');
  const broker = http.createServer((req, res) => handleLocalChatsBroker(req, res, async () => {
    let body = '';
    for await (const chunk of req) body += chunk;
    return body;
  })).listen(0, '127.0.0.1');
  try {
    await Promise.all([once(platform, 'listening'), once(broker, 'listening')]);
    process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}`;
    const bindingFingerprint = fingerprint();
    const local = publishLocalControl(broker.address().port, undefined, bindingFingerprint);
    const provider = 'antigravity';
    const providerHome = path.join(root, '.gemini', 'antigravity-cli');
    const providerHomeKey = homeKey(provider, providerHome);
    const sessionId = randomUUID();
    const transcript = antigravityTranscriptPath(providerHome, sessionId);
    await fs.mkdir(path.dirname(transcript), { recursive: true });
    await fs.writeFile(transcript, encode(user(0, 'old request'), model(1, 'old answer'), user(2, 'current prompt')));
    configureHome(provider, providerHome, true);
    const scope = { provider, providerHome, providerHomeKey, bindingFingerprint, sessionId, cwd: root, transcriptPath: transcript };
    const locator = registerLocator({ ...scope, event: 'SessionStart', eventId: randomUUID(), observedAt: new Date().toISOString() });
    const flush = async () => {
      await wakeLocalChats();
      await drainLocalCompletions();
    };
    const observe = async (fields, statusLine = false) => {
      const env = { ...process.env };
      delete env.WEACON_MANAGED_SESSION;
      delete env.WEACON_TASK_CONTEXT_TOKEN;
      const result = promisify(execFile)(process.execPath, [helper, ...(statusLine ? ['--weacon-status-line'] : [])], { env, encoding: 'utf8' });
      result.child.stdin.end(JSON.stringify({ cwd: root, ...(statusLine ? { conversation_id: sessionId, transcript_path: transcript }
        : { conversationId: sessionId, transcriptPath: transcript }), ...fields }));
      assert.equal((await result).stdout, '');
      await flush();
    };
    const idle = () => observe({ agent_state: 'idle' }, true);
    const completions = () => updates.flatMap(event => event.completion ? [event.completion] : []);
    await observe({ hookEventName: 'PreInvocation', initialNumSteps: 3, lastUserInput: 'must stay out of observation metadata' });
    assert.equal(updates.length, 0, 'observe while the activation is still waiting for attachment');
    assert.equal(readLocator(locator.locatorId).antigravityActivity.phase, 'running');
    saveLocator({ ...readLocator(locator.locatorId), ...ids });
    await flush();
    assert.ok(updates.some(event => event.runtimeState === 'running'));
    assert.equal(updates.some(event => event.antigravity), false);

    await fs.appendFile(transcript, encode(model(3, 'calling a tool', { tool_calls: [{ name: 'test' }] })));
    await observe({ hookEventName: 'PostInvocation', initialNumSteps: 3 });
    await observe({ hookEventName: 'PreInvocation', initialNumSteps: 4 });
    await observe({ ...successfulStop, fullyIdle: false });
    assert.equal(readLocator(locator.locatorId).antigravityActivity.phase, 'running');

    await observe(successfulStop);
    assert.equal(updates.at(-1).runtimeState, 'unknown');
    assert.equal(completions().length, 0, 'Stop does not turn a prior answer into a completion');
    await idle();
    assert.equal(updates.at(-1).runtimeState, 'idle');
    const text = encode(model(4, 'Final native answer'));
    await fs.appendFile(transcript, text.slice(0, -1));
    await flush();
    assert.equal(completions().length, 0, 'a partially written answer is not visible');
    await fs.appendFile(transcript, '\n');
    await flush();
    assert.deepEqual(completions().map(({ answer }) => answer), ['Final native answer']);
    assert.match(completions()[0].id, /^[a-f0-9]{64}$/);
    assert.equal(readLocator(locator.locatorId).lastNotifiedCompletionId, completions()[0].id);

    await observe(successfulStop);
    await fs.appendFile(transcript, encode(user(5, 'next prompt'), model(6, 'cancelled response')));
    await observe({ hookEventName: 'PreInvocation', initialNumSteps: 6 });
    await observe({ ...successfulStop, terminationReason: 'USER_CANCELED' });
    await observe(successfulStop); // A stray Stop has no matching PreInvocation.
    await idle();
    assert.equal(completions().length, 1);

    const send = async (event, antigravity, observedAt = new Date().toISOString()) => {
      const response = await fetch(`http://127.0.0.1:${broker.address().port}/internal/local-chats/observe`, {
        method: 'POST', headers: { authorization: `Bearer ${local.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...scope, event, eventId: randomUUID(), observedAt, antigravity }),
      });
      assert.equal(response.status, 202);
      await response.body?.cancel();
      await flush();
    };
    const runId = randomUUID();
    const startOffset = (await fs.stat(transcript)).size;
    await send('PreInvocation', { kind: 'acp-start', runId, startOffset });
    await fs.appendFile(transcript, encode(user(7, 'ACP prompt'), model(8, 'different native text')));
    await send('Stop', { kind: 'acp-stop', runId: randomUUID(), success: true, answerHash: antigravityAnswerHash('not this run') });
    assert.equal(readLocator(locator.locatorId).antigravityActivity.phase, 'running');
    await send('Stop', { kind: 'acp-stop', runId, success: true, answerHash: antigravityAnswerHash('ACP final answer') });
    assert.equal(completions().length, 1, 'ACP success cannot attach to unrelated persisted text');
    await fs.appendFile(transcript, encode(model(9, 'ACP final answer')));
    await flush();
    assert.deepEqual(completions().map(({ answer }) => answer), ['Final native answer', 'ACP final answer']);

    const lateRunId = randomUUID();
    const lateStartOffset = (await fs.stat(transcript)).size;
    const lateStartAt = new Date(Date.now() - 10).toISOString();
    await fs.appendFile(transcript, encode(user(10, 'ACP start waited for transcript'), model(11, 'Out of order answer')));
    await send('Stop', { kind: 'acp-stop', runId: lateRunId, success: true, answerHash: antigravityAnswerHash('Out of order answer') });
    assert.equal(completions().length, 2);
    await send('PreInvocation', { kind: 'acp-start', runId: lateRunId, startOffset: lateStartOffset }, lateStartAt);
    assert.equal(updates.at(-1).runtimeState, 'idle');
    assert.deepEqual(completions().map(({ answer }) => answer), ['Final native answer', 'ACP final answer', 'Out of order answer']);

    await fs.appendFile(transcript, encode(user(12, 'one prompt, multiple native executions'), model(13, 'provisional answer')));
    await observe({ hookEventName: 'PreInvocation', initialNumSteps: 13 });
    await observe(successfulStop);
    await observe({ agent_state: 'working' }, true);
    assert.equal(completions().length, 3, 'Stop cannot notify while another hook continues the ordinary turn');
    await observe({ hookEventName: 'PostInvocation', initialNumSteps: 14 });
    await fs.appendFile(transcript, encode(model(14, 'Final answer after native continuation')));
    await observe(successfulStop);
    await observe({ agent_state: 'idle', task_count: 1 }, true);
    assert.equal(completions().length, 3, 'an idle status with background work does not settle completion');
    await idle();
    assert.equal(completions().length, 4);
    assert.equal(completions().at(-1).answer, 'Final answer after native continuation');

    await fs.appendFile(transcript, encode(user(15, 'delayed native hooks'), model(16, 'Late native answer')));
    const delayedAt = Date.now() + 100;
    await send('Stop', { kind: 'native-stop', fullyIdle: true, success: true }, new Date(delayedAt + 2).toISOString());
    await send('PreInvocation', { kind: 'native-invocation', initialNumSteps: 17 }, new Date(delayedAt + 5).toISOString());
    await send('NativeUpdate', { kind: 'native-idle' }, new Date(delayedAt + 3).toISOString());
    assert.equal(completions().length, 4, 'idle waits for the earlier invocation to arrive');
    await send('PostInvocation', { kind: 'native-invocation', initialNumSteps: 16 }, new Date(delayedAt + 1).toISOString());
    assert.equal(completions().length, 5);
    assert.equal(completions().at(-1).answer, 'Late native answer');
    assert.equal(readLocator(locator.locatorId).antigravityActivity.phase, 'running', 'late idle cannot hide the newer active turn');

    const reopenAt = delayedAt + 1_000;
    const reopen = (offset) => new Date(reopenAt + offset).toISOString();
    const pendingRun = randomUUID();
    const pendingOffset = (await fs.stat(transcript)).size;
    await send('PreInvocation', { kind: 'acp-start', runId: pendingRun, startOffset: pendingOffset }, reopen(-8));
    await fs.appendFile(transcript, encode(user(17, 'completed ACP run before restart')));
    await send('Stop', { kind: 'acp-stop', runId: pendingRun, success: true,
      answerHash: antigravityAnswerHash('ACP answer retained across restart') }, reopen(-7));
    const pendingProof = readLocator(locator.locatorId).antigravityActivity.pending.at(-1);
    assert.equal(completions().length, 5, 'the confirmed ACP answer has yet to land in the transcript');

    const abandonedRun = randomUUID();
    const abandonedOffset = (await fs.stat(transcript)).size;
    await send('PreInvocation', { kind: 'acp-start', runId: abandonedRun, startOffset: abandonedOffset }, reopen(-5));
    await send('SessionStart', undefined, reopen(-6));
    assert.equal(readLocator(locator.locatorId).antigravityActivity.start.runId, abandonedRun, 'a stale SessionStart cannot clear the active run');
    await send('SessionStart', undefined, reopen(0));
    let restarted = readLocator(locator.locatorId).antigravityActivity;
    assert.equal(restarted.start, undefined);
    assert.deepEqual(restarted.pending.at(-1), pendingProof, 'reopening keeps an already-confirmed completion awaiting its transcript');

    await send('PreInvocation', { kind: 'acp-start', runId: randomUUID(), startOffset: abandonedOffset }, reopen(-1));
    await send('Stop', { kind: 'acp-stop', runId: abandonedRun, success: true, answerHash: antigravityAnswerHash('abandoned') }, reopen(1));
    restarted = readLocator(locator.locatorId).antigravityActivity;
    assert.equal(restarted.start, undefined, 'delayed hooks cannot revive a previous execution');
    assert.equal(restarted.unmatchedAcpStop, undefined);
    await fs.appendFile(transcript, encode(model(18, 'ACP answer retained across restart'), user(19, 'ordinary Antigravity after restart')));
    await send('PreInvocation', { kind: 'native-invocation', initialNumSteps: 20 }, reopen(2));
    assert.equal(readLocator(locator.locatorId).antigravityActivity.phase, 'running');
    await fs.appendFile(transcript, encode(model(20, 'Ordinary answer after restart')));
    await send('Stop', { kind: 'native-stop', fullyIdle: true, success: true }, reopen(3));
    await send('NativeUpdate', { kind: 'native-idle' }, reopen(4));
    assert.deepEqual(completions().slice(5).map(({ answer }) => answer),
      ['ACP answer retained across restart', 'Ordinary answer after restart']);

    const queue = path.join(localChatsRoot(), 'queue');
    assert.deepEqual(await fs.readdir(queue), []);
  } finally {
    await wakeLocalChats();
    await drainLocalCompletions();
    for (const server of [platform, broker]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await fs.rm(root, { recursive: true, force: true });
  }
});
