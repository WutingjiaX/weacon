import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAction } from '../dist/actions/index.js';
import { streamCodexAppServerRun } from '../dist/actions/tasks.js';
import { resolveChatTarget, validateChatOperationInput } from '../dist/chat-operations.js';
import { publishLocalControl } from '../dist/local-control.js';
import { startServer } from '../dist/server.js';
import { clearTaskContexts, taskContextEnv } from '../dist/task-context.js';
import { resolveTaskTarget, validateChatCreationInput } from '../dist/chat-creation.js';
import {
  CHAT_CREATION_TOKEN_ENV, CHAT_TURN_TOKEN_HEADER, admitChatCreationTurn, revokeChatCreationTurn, withChatCreationTurn,
} from '../dist/chat-creation-context.js';

function cli(args, env, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/cli.js', 'chat', ...args], {
      cwd: path.resolve(import.meta.dirname, '..'), env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('targets accept only IDs and connected-platform Chat links, with exact base path', () => {
  const platform = 'https://weacon.example/weacon';
  assert.equal(resolveChatTarget('chat-1', platform), 'chat-1');
  for (const id of ['52f9fd08-1234-4567-8901-abcd12345678', '019a70e0-1234-7567-8901-abcd12345678', 'a'.repeat(128)]) {
    assert.equal(resolveChatTarget(id, platform), id);
  }
  assert.throws(() => resolveChatTarget('a'.repeat(129), platform));
  assert.equal(resolveChatTarget(`${platform}/tasks?task=task-1&chat=chat-1&messageId=native`, platform), 'chat-1');
  assert.equal(resolveChatTarget(`${platform}/requirements?requirement=req-1&chat=chat-1`, platform), 'chat-1');
  assert.equal(resolveChatTarget('https://weacon.example/tasks?chat=chat-1', 'https://weacon.example/'), 'chat-1');
  for (const target of [
    'https://evil.example/weacon/tasks?chat=chat-1', 'https://weacon.example/tasks?chat=chat-1',
    `${platform}-evil/tasks?chat=chat-1`, `${platform}/api/tasks?chat=chat-1`,
    `${platform}/tasks?chat=chat-1&chat=chat-2`, `${platform}/tasks?chat=../bad`,
    'https://name:secret@weacon.example/weacon/tasks?chat=chat-1', '../chat-1',
  ]) assert.throws(() => resolveChatTarget(target, platform));
});

test('operation validation excludes caller-supplied actor/context and enforces receipt identities', () => {
  const input = { operation: 'send', chat: 'chat-1', text: '  preserve text\n', requestId: crypto.randomUUID() };
  assert.equal(validateChatOperationInput(input).text, input.text);
  for (const extra of [{ actor: 'owner' }, { agentId: 'other' }, { sourceContext: {} }, { sourceTurn: {} }]) {
    assert.throws(() => validateChatOperationInput({ ...input, ...extra }), /unknown/);
  }
  assert.throws(() => validateChatOperationInput({ ...input, requestId: 'unsafe' }), /UUID/);
  assert.throws(() => validateChatOperationInput({ ...input, text: ' ' }), /non-empty/);
  assert.throws(() => validateChatOperationInput({ operation: 'receipt', chat: 'chat-1' }), /UUID/);
  assert.throws(() => validateChatOperationInput({ operation: 'queue-list', chat: 'chat-1', text: 'extra' }), /text/);
});

test('creation resolves an exact Task on the connected Platform', () => {
  const base = 'https://weacon.example/weacon';
  assert.equal(resolveTaskTarget('task-1', base), 'task-1');
  assert.equal(resolveTaskTarget(`${base}/tasks?task=task-1`, base), 'task-1');
  assert.equal(resolveTaskTarget(`${base}/requirements?task=task-1&chat=chat-1`, base), 'task-1');
  for (const target of ['https://different.example/weacon/tasks?task=task-1',
    'https://weacon.example/tasks?task=task-1', `${base}/tasks?task=task-1&task=task-2`,
    `${base}/api/tasks?task=task-1`, `${base}/tasks?task=../bad`]) {
    assert.throws(() => resolveTaskTarget(target, base));
  }
});

test('creation accepts only an exact Weacon Agent reference, exclusive of provider', () => {
  const requestId = crypto.randomUUID();
  const input = { operation: 'create', requestId };
  const personal = { scope: 'personal', agentId: 42 };
  const team = { scope: 'team', agentId: 108, teamId: 12 };
  assert.deepEqual(validateChatCreationInput({ ...input, agentRef: personal }).agentRef, personal);
  assert.deepEqual(validateChatCreationInput({ ...input, agentRef: team }).agentRef, team);
  for (const agentRef of [null, [], { ...personal, owner: 'other' }, { ...personal, teamId: 12 },
    { ...personal, agentId: '42' }, { ...personal, agentId: Number.MAX_SAFE_INTEGER + 1 },
    { scope: 'team', agentId: 108 }, { ...team, teamId: -1 }, { ...team, scope: 'all' }]) {
    assert.throws(() => validateChatCreationInput({ ...input, agentRef }));
  }
  assert.throws(() => validateChatCreationInput({ ...input, agentRef: personal, provider: 'codex' }), /--provider/);
  assert.throws(() => validateChatCreationInput({ operation: 'create-receipt', requestId, agentRef: personal }), /unknown/);
});

test('CLI uses one broker, preserves Task scope and receipts, and never falls back from expired Task tokens', async (t) => {
  const keys = ['HOME', 'PATH', 'WEACON_URL', 'WEACON_AUTH', 'WEACON_AGENT_LOCAL_URL', 'WEACON_CODEX_APP_SERVER'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-operations-'));
  process.env.HOME = home;
  process.env.WEACON_AUTH = 'binding-secret-never-in-cli';
  process.env.WEACON_CODEX_APP_SERVER = '1';
  // The busy-turn test needs the app-server path even on a fresh installation.
  // The stream below supplies the server. Only its capability probe may run.
  fs.writeFileSync(path.join(home, 'codex'), '#!/bin/sh\n[ "$1 $2" = "app-server --help" ]\n', { mode: 0o755 });
  process.env.PATH = home + path.delimiter + process.env.PATH;
  const requests = [];
  let reply = { status: 200, body: { ok: true, status: 'accepted' } };
  let dropConnection = false;
  let rejectSourceTurn = false;
  const platform = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ url: req.url, auth: req.headers.authorization, turnToken: req.headers[CHAT_TURN_TOKEN_HEADER], body });
    if (dropConnection) { res.destroy(); return; }
    if (rejectSourceTurn && body.sourceTurn) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unknown chat operation field' }));
      return;
    }
    res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
  process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}/weacon`;
  const agent = await startServer(0);
  process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${agent.port}`;
  publishLocalControl(agent.port);
  t.after(async () => {
    await agent.close();
    await new Promise((resolve) => platform.close(resolve));
    clearTaskContexts();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const hostEnv = { ...process.env, WEACON_AUTH: '' };
  delete hostEnv.WEACON_TASK_CONTEXT_TOKEN;
  delete hostEnv[CHAT_CREATION_TOKEN_ENV];
  const taskEnv = { ...hostEnv, ...taskContextEnv('task-1', 'codex', 'source-chat') };
  const sourceContext = { taskId: 'task-1', provider: 'codex', chatId: 'source-chat' };
  const broker = (token, body, turnToken) => fetch(`${process.env.WEACON_AGENT_LOCAL_URL}/internal/chat-operations`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, ...(turnToken ? { [CHAT_TURN_TOKEN_HEADER]: turnToken } : {}) },
    body: JSON.stringify(body),
  });
  for (const args of [
    ['send', '--text', 'hello'], ['queue', 'add', '--stdin'], ['queue', 'list'],
    ['queue', 'cancel', '--message-id', 'queue-1'], ['stop'], ['steer', '--text', 'guide'],
    ['inspect'], ['receipt', '--request-id', crypto.randomUUID()],
  ]) {
    const result = await cli([...args, '--chat', 'target-chat', '--json'], taskEnv, 'piped\ntext');
    assert.equal(result.code, 0, result.stderr);
    const request = requests.at(-1);
    assert.equal(request.url, '/weacon/api/agents/chats/operations');
    assert.equal(request.auth, 'Bearer binding-secret-never-in-cli');
    assert.deepEqual(request.body.sourceContext, sourceContext);
    assert.equal(request.body.sessionId, 'target-chat');
    assert.equal(request.body.chatId, undefined);
    assert.equal(request.body.actor, undefined);
    assert.equal(result.stdout.includes('binding-secret'), false);
    if (args.includes('--stdin')) assert.equal(request.body.text, 'piped\ntext');
  }
  const fromHost = await cli(['inspect', '--chat', `${process.env.WEACON_URL}/tasks?task=t&chat=target-chat`, '--json'], hostEnv);
  assert.equal(fromHost.code, 0, fromHost.stderr);
  assert.equal(requests.at(-1).body.sourceContext, undefined);

  reply = { status: 200, body: { ok: true, devboxes: [{ devboxId: 'remote-box', tasks: [{ taskId: 'remote-task' }] }] } };
  const targets = await cli(['targets', '--devbox', 'remote-box', '--json'], hostEnv);
  assert.equal(targets.code, 0, targets.stderr);
  assert.equal(JSON.parse(targets.stdout).devboxes[0].tasks[0].taskId, 'remote-task');
  assert.equal(requests.at(-1).body.devboxId, 'remote-box');
  const taskTargets = await cli(['targets', '--json'], taskEnv);
  assert.equal(taskTargets.code, 0, taskTargets.stdout + taskTargets.stderr);
  assert.deepEqual(requests.at(-1).body.sourceContext, sourceContext);

  const selector = { kind: 'chats', devboxId: 'remote-box', taskId: 'remote-task', chatId: 'target-chat' };
  const directoryArgs = ['directory', '--selector', JSON.stringify(selector)];
  reply = { status: 200, body: { ok: true, items: [{ ...selector, name: 'Target' }], nextCursor: null } };
  const directory = await cli(directoryArgs, hostEnv);
  assert.equal(directory.code, 0, directory.stderr);
  assert.equal(JSON.parse(directory.stdout).items[0].chatUrl, `${process.env.WEACON_URL}/tasks?task=remote-task&chat=target-chat`);
  assert.deepEqual(requests.at(-1).body, { operation: 'directory', agentId: requests.at(-1).body.agentId, selector });
  const callsBeforeRejectedDirectory = requests.length;
  const taskDirectory = await cli(directoryArgs, taskEnv);
  assert.equal(taskDirectory.code, 1);
  assert.match(JSON.parse(taskDirectory.stdout).error, /local control token/);
  assert.equal(requests.length, callsBeforeRejectedDirectory);

  const createId = crypto.randomUUID();
  const createArgs = ['create', '--task', `${process.env.WEACON_URL}/tasks?task=remote-task`,
    '--devbox', 'remote-box', '--provider', 'codex', '--title', '测试', '--request-id', createId, '--json'];
  reply = { status: 200, body: { ok: true, status: 'accepted', taskId: 'remote-task', chatId: 'new-chat' } };
  const created = await cli(createArgs, hostEnv);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).chatUrl, `${process.env.WEACON_URL}/tasks?task=remote-task&chat=new-chat`);
  assert.deepEqual(requests.at(-1).body, { agentId: requests.at(-1).body.agentId,
    operation: 'create', taskId: 'remote-task', devboxId: 'remote-box', provider: 'codex', title: '测试', requestId: createId });
  const receipt = await cli(['receipt', '--request-id', createId, '--json'], hostEnv);
  assert.equal(receipt.code, 0, receipt.stderr);
  assert.equal(requests.at(-1).body.operation, 'create-receipt');

  const taskCreateId = crypto.randomUUID();
  const taskCreated = await cli(['create', '--request-id', taskCreateId, '--json'], taskEnv);
  assert.equal(taskCreated.code, 0, taskCreated.stdout + taskCreated.stderr);
  assert.deepEqual(requests.at(-1).body, { agentId: requests.at(-1).body.agentId,
    operation: 'create', taskId: 'task-1', provider: 'codex', requestId: taskCreateId, sourceContext });
  const taskReceipt = await cli(['receipt', '--request-id', taskCreateId, '--json'], taskEnv);
  assert.equal(taskReceipt.code, 0, taskReceipt.stdout + taskReceipt.stderr);
  assert.deepEqual(requests.at(-1).body, { agentId: requests.at(-1).body.agentId,
    operation: 'create-receipt', requestId: taskCreateId, sourceContext });

  const personalAgent = { scope: 'personal', agentId: 42 };
  const boundCreateId = crypto.randomUUID();
  reply = { status: 200, body: { ok: true, status: 'accepted', taskId: 'task-1', chatId: 'agent-chat',
    provider: 'pi', agentRef: personalAgent } };
  const bound = await cli(['create', '--agent-id', '42', '--request-id', boundCreateId, '--json'], taskEnv);
  assert.equal(bound.code, 0, bound.stdout + bound.stderr);
  assert.deepEqual(requests.at(-1).body, { agentId: requests.at(-1).body.agentId, operation: 'create',
    taskId: 'task-1', agentRef: personalAgent, requestId: boundCreateId, sourceContext });
  const boundReceipt = await cli(['receipt', '--request-id', boundCreateId, '--json'], taskEnv);
  assert.equal(boundReceipt.code, 0, boundReceipt.stdout + boundReceipt.stderr);
  assert.deepEqual(JSON.parse(boundReceipt.stdout), JSON.parse(bound.stdout));

  const teamAgent = { scope: 'team', agentId: 108, teamId: 12 };
  const teamCreateId = crypto.randomUUID();
  reply = { status: 200, body: { ok: true, status: 'accepted', taskId: 'remote-task', chatId: 'team-agent-chat',
    provider: 'dsh', agentRef: teamAgent } };
  const teamArgs = ['create', '--agent-id', '108', '--scope', 'team', '--team-id', '12', '--request-id', teamCreateId];
  const boundTeam = await cli([...teamArgs, '--task', 'remote-task', '--json'], hostEnv);
  assert.equal(boundTeam.code, 0, boundTeam.stdout + boundTeam.stderr);
  assert.deepEqual(requests.at(-1).body, { agentId: requests.at(-1).body.agentId, operation: 'create',
    taskId: 'remote-task', agentRef: teamAgent, requestId: teamCreateId });
  const beforeInvalidAgentCreations = requests.length;
  const noHostTask = await cli([...teamArgs, '--json'], hostEnv);
  assert.equal(noHostTask.code, 1);
  assert.match(JSON.parse(noHostTask.stdout).error, /requires --task/);
  for (const args of [['--scope', 'team'], ['--agent-id', '108', '--scope', 'team'],
    ['--agent-id', '42', '--team-id', '12'], ['--agent-id', '42', '--provider', 'codex'], ['--agent-id', '4.2e1']]) {
    const invalid = await cli(['create', ...args, '--json'], taskEnv);
    assert.equal(invalid.code, 1, invalid.stdout + invalid.stderr);
  }
  assert.equal(requests.length, beforeInvalidAgentCreations, 'invalid Agent creation must not reach Platform');

  const beforeDenied = requests.length;
  const unscopedTask = taskContextEnv('task-1', 'codex');
  assert.equal((await broker(unscopedTask.WEACON_TASK_CONTEXT_TOKEN, { operation: 'targets' })).status, 403);
  assert.equal((await broker('expired', { operation: 'targets' })).status, 401);
  for (const extra of [{ sourceContext }, { sourceTurn: {} }, { actor: 'owner' }, { agentId: 'other' }]) {
    assert.equal((await broker(taskEnv.WEACON_TASK_CONTEXT_TOKEN, { operation: 'targets', ...extra })).status, 400);
  }
  assert.equal(requests.length, beforeDenied);
  const scoped = { type: 'task-chat-send-codex', actionId: 'source-action',
    payload: { taskId: 'task-1', chatId: 'source-chat', messageId: 'source-message', chatCreationContext: 1 } };
  await withChatCreationTurn(scoped, async () => {
    admitChatCreationTurn('source-chat', 'source-action');
    const turnEnv = { ...hostEnv, ...taskContextEnv('task-1', 'codex', 'source-chat') };
    const sourceTurn = { taskId: 'task-1', chatId: 'source-chat', provider: 'codex', actionId: 'source-action', messageId: 'source-message' };
    const legacyCreationToken = turnEnv[CHAT_CREATION_TOKEN_ENV];
    const legacyCreate = { operation: 'create', requestId: crypto.randomUUID() };
    assert.equal((await broker(legacyCreationToken, legacyCreate)).status, 200);
    assert.deepEqual(requests.at(-1).body.sourceTurn, sourceTurn);
    assert.equal(requests.at(-1).body.sourceContext, undefined);
    const direct = await broker(legacyCreationToken, { operation: 'inspect', chat: 'other-chat' });
    assert.equal(direct.status, 403, 'creation token cannot control existing Chats');

    const fromTurn = await cli(['create', '--agent-id', '42', '--json'], turnEnv);
    assert.equal(fromTurn.code, 0, fromTurn.stdout + fromTurn.stderr);
    assert.deepEqual(requests.at(-1).body.sourceTurn, sourceTurn);
    assert.deepEqual(requests.at(-1).body.agentRef, personalAgent);
    assert.equal(requests.at(-1).body.provider, undefined);
    assert.equal(requests.at(-1).body.sourceContext, undefined);
    assert.equal(requests.at(-1).turnToken, undefined);
    assert.equal(JSON.stringify(requests.at(-1).body).includes(legacyCreationToken), false);
    const mismatchedScope = taskContextEnv('task-1', 'codex', 'other-chat');
    assert.equal((await broker(mismatchedScope.WEACON_TASK_CONTEXT_TOKEN, legacyCreate, legacyCreationToken)).status, 200);
    assert.deepEqual(requests.at(-1).body.sourceContext, { ...sourceContext, chatId: 'other-chat' });
    assert.equal(requests.at(-1).body.sourceTurn, undefined);

    const turnReceipt = await cli(['receipt', '--request-id', JSON.parse(fromTurn.stdout).requestId, '--json'], turnEnv);
    assert.equal(turnReceipt.code, 0, turnReceipt.stdout + turnReceipt.stderr);
    assert.deepEqual(requests.at(-1).body.sourceContext, sourceContext);
    assert.equal(requests.at(-1).body.sourceTurn, undefined);

    const inspectArgs = ['inspect', '--chat', 'target-chat', '--json'];
    const authorized = await cli(inspectArgs, turnEnv);
    assert.equal(authorized.code, 0, authorized.stderr);
    assert.deepEqual(requests.at(-1).body.sourceTurn, sourceTurn);
    assert.deepEqual(requests.at(-1).body.sourceContext, sourceContext);
    assert.equal(requests.at(-1).turnToken, undefined);
    assert.equal(JSON.stringify(requests.at(-1).body).includes(turnEnv[CHAT_CREATION_TOKEN_ENV]), false);
    for (const [taskId, provider, chatId] of [
      ['other-task', 'codex', 'source-chat'], ['task-1', 'traex', 'source-chat'], ['task-1', 'codex', 'other-chat'],
    ]) {
      const mismatched = await cli(inspectArgs, { ...turnEnv, ...taskContextEnv(taskId, provider, chatId) });
      assert.equal(mismatched.code, 0, mismatched.stderr);
      assert.equal(requests.at(-1).body.sourceTurn, undefined);
    }

    const sendId = crypto.randomUUID();
    const sendArgs = ['send', '--chat', 'target-chat', '--text', 'hello', '--request-id', sendId, '--json'];
    rejectSourceTurn = true;
    const beforeLegacy = requests.length;
    const legacy = await cli(sendArgs, turnEnv);
    rejectSourceTurn = false;
    assert.equal(legacy.code, 0, legacy.stderr);
    assert.equal(requests.length, beforeLegacy + 2);
    const { sourceTurn: firstTurn, ...firstBody } = requests.at(-2).body;
    assert.deepEqual(firstTurn, sourceTurn);
    assert.equal(firstBody.requestId, sendId);
    assert.deepEqual(requests.at(-1).body, firstBody);

    const previousReply = reply;
    for (const rejected of [
      { status: 403, body: { ok: false, error: 'unknown chat operation field' } },
      { status: 400, body: { ok: false, error: 'unknown chat operation field', actionId: 'possible-dispatch' } },
      { status: 202, body: { ok: false, status: 'unknown' } },
    ]) {
      reply = rejected;
      const beforeResponse = requests.length;
      const result = await cli(sendArgs, turnEnv);
      assert.equal(result.code, 1);
      assert.equal(requests.length, beforeResponse + 1, 'never retry a possibly dispatched command');
    }
    reply = previousReply;
    await withChatCreationTurn({ ...scoped, payload: { ...scoped.payload, operation: 'steer' } },
      async () => ({ ok: true, type: scoped.type }));
    const legacyScope = await cli(inspectArgs, turnEnv);
    assert.equal(legacyScope.code, 0, legacyScope.stderr);
    assert.equal(requests.at(-1).body.sourceTurn, undefined);
    const revoked = await broker(legacyCreationToken, legacyCreate);
    assert.equal(revoked.status, 401);
    const afterRevocation = await cli(['create', '--json'], turnEnv);
    assert.equal(afterRevocation.code, 0, afterRevocation.stdout + afterRevocation.stderr);
    assert.deepEqual(requests.at(-1).body.sourceContext, sourceContext);
    assert.equal(requests.at(-1).body.sourceTurn, undefined);
    return { ok: true, type: scoped.type };
  });

  await withChatCreationTurn(scoped, async () => {
    admitChatCreationTurn('source-chat', 'source-action');
    const oldEnv = { ...hostEnv, ...taskContextEnv('task-1', 'codex', 'source-chat') };
    const guest = { type: scoped.type, actionId: 'guest-action',
      payload: { taskId: 'task-1', chatId: 'source-chat', text: 'busy prompt', messageId: 'guest-message', operation: 'turn' } };
    const worktree = path.join(home, '.weacon', 'tasks', 'task-1', 'worktree');
    fs.mkdirSync(worktree, { recursive: true });
    let notify;
    const running = streamCodexAppServerRun({ type: scoped.type, taskId: 'task-1', chatId: 'source-chat',
      sessionId: 'source-session', cwd: worktree, operation: 'turn', codexHome: home,
      appServer: { subscribe(listener) { notify = listener; return () => {}; } },
      startedPayload: {}, start: async () => {} });
    try {
      const busy = await runAction(guest);
      assert.equal(busy.ok, false);
      assert.match(busy.error, /already has an active turn/);
      const stillAuthorized = await cli(['inspect', '--chat', 'target-chat', '--json'], oldEnv);
      assert.equal(stillAuthorized.code, 0, stillAuthorized.stderr);
      assert.equal(requests.at(-1).body.sourceTurn.actionId, scoped.actionId);
      const canStillCreate = await cli(createArgs, oldEnv);
      assert.equal(canStillCreate.code, 0, canStillCreate.stderr);
    } finally {
      notify({ method: 'turn/completed', params: { threadId: 'source-session', turn: { status: 'completed' } } });
      await running;
    }
    await withChatCreationTurn(guest, async () => {
      // A reused provider still has oldEnv. Simulate admission even when the
      // preceding provider had no action ID to revoke through its callback.
      admitChatCreationTurn('source-chat', 'guest-action');
      const fromReusedProvider = await cli(['inspect', '--chat', 'target-chat', '--json'], oldEnv);
      assert.equal(fromReusedProvider.code, 0, fromReusedProvider.stderr);
      assert.equal(requests.at(-1).body.sourceTurn, undefined);
      return { ok: true, type: scoped.type };
    });
    assert.equal(taskContextEnv('task-1', 'codex', 'source-chat')[CHAT_CREATION_TOKEN_ENV], undefined);
    return { ok: true, type: scoped.type };
  });

  for (const revocation of ['stop', 'terminal']) {
    await withChatCreationTurn(scoped, async () => {
      if (revocation === 'stop') {
        await withChatCreationTurn({ ...scoped, payload: { ...scoped.payload, operation: 'command', command: 'stop' } },
          async () => ({ ok: true, type: scoped.type }));
      } else {
        revokeChatCreationTurn('source-chat', 'source-action');
      }
      admitChatCreationTurn('source-chat', 'source-action');
      assert.equal(taskContextEnv('task-1', 'codex', 'source-chat')[CHAT_CREATION_TOKEN_ENV], undefined);
      return { ok: true, type: scoped.type };
    });
  }

  const childAction = { type: scoped.type, actionId: 'agent-mention-action', payload: {
    taskId: 'task-1', chatId: 'agent-child', messageId: 'agent-child', resume: false,
    agentMentionTurn: true, subagentInjectionId: 'agent-mention-action',
  } };
  const unauthorizedChild = await fetch(`${process.env.WEACON_AGENT_LOCAL_URL}/action`, {
    method: 'POST', body: JSON.stringify(childAction),
  });
  assert.equal(unauthorizedChild.status, 401);
  await withChatCreationTurn(childAction, async () => {
    admitChatCreationTurn(childAction.payload.chatId, childAction.actionId);
    const childScope = taskContextEnv('task-1', 'codex', 'agent-child');
    const childTurnToken = childScope[CHAT_CREATION_TOKEN_ENV];
    assert.ok(childTurnToken);
    const fromChild = await cli(['create', '--json'], { ...hostEnv, ...childScope });
    assert.equal(fromChild.code, 0, fromChild.stdout + fromChild.stderr);
    assert.deepEqual(requests.at(-1).body.sourceTurn, {
      taskId: 'task-1', chatId: 'agent-child', provider: 'codex', actionId: childAction.actionId, messageId: 'agent-child',
    });

    const beforeControls = requests.length;
    assert.equal((await broker(childTurnToken, { operation: 'create', requestId: crypto.randomUUID() })).status, 401);
    assert.equal(requests.length, beforeControls, 'the child turn token alone must not authenticate a request');
    const send = await broker(childScope.WEACON_TASK_CONTEXT_TOKEN, {
      operation: 'send', chat: 'target-chat', text: 'hello', requestId: crypto.randomUUID(),
    }, childTurnToken);
    assert.equal(send.status, 200);
    assert.equal(requests.at(-1).body.sourceContext.chatId, 'agent-child');
    assert.equal(requests.at(-1).body.sourceTurn, undefined, 'a child turn must not gain owner conversation control');
    revokeChatCreationTurn(childAction.payload.chatId, childAction.actionId);
    return { ok: true, type: childAction.type };
  });
  await withChatCreationTurn({ ...childAction, payload: { ...childAction.payload, messageId: undefined } }, async () => {
    admitChatCreationTurn(childAction.payload.chatId, childAction.actionId);
    assert.equal(taskContextEnv('task-1', 'codex', 'agent-child')[CHAT_CREATION_TOKEN_ENV], undefined,
      'an Agent result injection without an attributed message must not mint a token');
    return { ok: true, type: childAction.type };
  });

  const beforeInvalid = requests.length;
  for (const env of [{ ...hostEnv, WEACON_TASK_CONTEXT_TOKEN: 'expired' }, { ...hostEnv, WEACON_TASK_CONTEXT_TOKEN: '' }]) {
    const result = await cli(['send', '--chat', 'target-chat', '--text', 'no'], env);
    assert.equal(result.code, 1);
    assert.match(result.stdout + result.stderr, /invalid.*context/);
  }
  const external = await cli(['inspect', '--chat', 'https://evil.example/weacon/tasks?chat=target-chat', '--json'], hostEnv);
  assert.equal(external.code, 1);
  assert.equal(requests.length, beforeInvalid);
  const badJson = await fetch(`${process.env.WEACON_AGENT_LOCAL_URL}/internal/chat-operations`, {
    method: 'POST', headers: { authorization: `Bearer ${taskEnv.WEACON_TASK_CONTEXT_TOKEN}` }, body: '{broken',
  });
  assert.equal(badJson.status, 400);

  const requestId = crypto.randomUUID();
  for (const status of ['pending', 'unknown']) {
    reply = { status: 202, body: { ok: false, delivery: { status, messageId: requestId } } };
    const result = await cli(['steer', '--chat', 'target-chat', '--text', 'guide', '--request-id', requestId, '--json'], taskEnv);
    assert.equal(result.code, 1);
    assert.deepEqual(JSON.parse(result.stdout), { ...reply.body, requestId });
  }
  reply = { status: 403, body: { ok: false, error: 'sharing is disabled' } };
  const denied = await cli(['send', '--chat', 'target-chat', '--text', 'hello', '--request-id', requestId, '--json'], hostEnv);
  assert.equal(denied.code, 1);
  assert.equal(JSON.parse(denied.stdout).error, 'sharing is disabled');
  assert.equal(JSON.parse(denied.stdout).requestId, requestId);

  const beforeRedirect = requests.length;
  reply = { status: 307, body: { ok: false }, headers: { location: `${process.env.WEACON_URL}/unexpected` } };
  const redirect = await cli(['send', '--chat', 'target-chat', '--text', 'hello', '--request-id', requestId, '--json'], hostEnv);
  assert.equal(redirect.code, 1);
  assert.equal(JSON.parse(redirect.stdout).status, 'unknown');
  assert.equal(requests.length, beforeRedirect + 1, 'binding credentials are never forwarded across redirects');

  const unsafeTarget = `${process.env.WEACON_URL}/tasks?chat=target-chat&extra=$(touch 'bad')`;
  const printable = await cli(['send', '--chat', unsafeTarget, '--text', 'hello', '--request-id', requestId], hostEnv);
  assert.equal(printable.code, 1);
  assert.match(printable.stderr, /--chat 'http:/);
  assert.ok(printable.stderr.includes("'\\''bad'\\''"), 'printed recovery command shell-quotes the target');

  dropConnection = true;
  const beforeDrop = requests.length;
  const dropped = await cli(['send', '--chat', 'target-chat', '--text', 'hello', '--request-id', requestId, '--json'], hostEnv);
  assert.equal(dropped.code, 1);
  assert.equal(JSON.parse(dropped.stdout).status, 'unknown');
  assert.equal(JSON.parse(dropped.stdout).requestId, requestId);
  assert.equal(requests.length, beforeDrop + 1, 'never retry a mutation automatically');
});

test('CLI preserves chat status and validates message input before contacting the broker', async () => {
  const env = { ...process.env, WEACON_AGENT_LOCAL_URL: '', WEACON_TASK_CONTEXT_TOKEN: '' };
  const help = await cli(['--help'], env);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /status/);
  assert.match(help.stdout, /send/);
  assert.match(help.stdout, /queue/);
  for (const args of [[], ['--text', 'hello', '--stdin']]) {
    const result = await cli(['send', '--chat', 'chat-1', ...args], env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /exactly one/);
  }
});
