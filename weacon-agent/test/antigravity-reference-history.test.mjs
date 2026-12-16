import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeAntigravityReferenceHistory } from '../dist/actions/antigravity-reference-history.js';
import { registerLocator } from '../dist/local-chats/locator.js';
import { antigravityTranscriptPath } from '../dist/local-chats/native-antigravity.js';
import { configureHome, fingerprint, homeKey, saveLocator } from '../dist/local-chats/store.js';

const timestamp = '2026-12-07T07:00:00.000Z';

async function fixture(t) {
  const previousHome = process.env.HOME;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'weacon-agy-reference-'));
  process.env.HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });
  const scope = { taskId: randomUUID(), chatId: randomUUID(), sessionId: randomUUID() };
  const destination = path.join(home, 'snapshot.jsonl');
  const save = (extra = {}) => writeAntigravityReferenceHistory({ ...scope, destination, signal: new AbortController().signal, ...extra });
  const messages = async () => (await fs.readFile(destination, 'utf8')).trimEnd().split('\n').map(JSON.parse);
  return { home, scope, destination, save, messages };
}

async function prepareManaged({ home, scope }) {
  const task = path.join(home, '.weacon', 'tasks', scope.taskId);
  const dir = path.join(task, 'sessions', 'antigravity', scope.chatId);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.join(task, 'worktree'));
  await fs.writeFile(path.join(dir, 'session.json'), JSON.stringify({ sessionId: scope.sessionId, systemPrompt: 'private context' }));
  return path.join(dir, 'events.jsonl');
}

test('managed snapshot keeps ordered visible text once and never publishes a scope mismatch or partial file', async t => {
  const setup = await fixture(t);
  const file = await prepareManaged(setup);
  const event = (type, values, actionId = 'first') => JSON.stringify({ type, action_id: actionId, created_at: timestamp,
    payload: { ...setup.scope, ...values } }) + '\n';
  await fs.writeFile(file, [
    event('input-received', { sessionId: undefined, text: '你好吗', resources: [{ bytes: 'private resource' }], cwd: 'private cwd' }),
    event('started', { text: '你好吗' }),
    event('progress', { event: { method: 'item/completed', params: { item: { type: 'reasoning', text: 'private reasoning' } } } }),
    event('progress', { event: { method: 'item/completed', params: { item: { type: 'mcpToolCall', arguments: 'private tool' } } } }),
    event('progress', { event: { method: 'item/completed', params: { item: { type: 'agentMessage', text: '你好' } } } }),
    event('chat-done', { answer: '你好' }),
    event('started', { text: 'legacy user' }, 'legacy'),
    event('chat-done', { answer: 'legacy answer' }, 'legacy'),
    event('started', { text: 'running user' }, 'running'),
    event('progress', { event: { type: 'item.updated', item: { type: 'agent_message', text: 'unfinished delta' } } }, 'running'),
  ].join('') + '{"type":"partial');
  await setup.save();
  const expected = [{ type: 'session', format: 'antigravity-history-v1', provider: 'antigravity', ...setup.scope },
    { role: 'user', text: '你好吗', createdAt: timestamp }, { role: 'assistant', text: '你好', createdAt: timestamp },
    { role: 'user', text: 'legacy user', createdAt: timestamp }, { role: 'assistant', text: 'legacy answer', createdAt: timestamp },
    { role: 'user', text: 'running user', createdAt: timestamp }];
  assert.deepEqual(await setup.messages(), expected);
  assert.equal((await fs.stat(setup.destination)).mode & 0o777, 0o600);
  await assert.rejects(setup.save({ sessionId: randomUUID() }), /原生会话与当前对话不匹配/);
  await assert.rejects(setup.save({ chatId: randomUUID() }), { message: '找不到 Antigravity 会话历史' });
  await fs.appendFile(file, `\n${event('started', { chatId: randomUUID(), text: 'another chat' })}`);
  await assert.rejects(setup.save(), /历史记录与被引用对话不匹配/);
  assert.deepEqual(await setup.messages(), expected);
  assert.ok(!(await fs.readdir(setup.home)).some(name => name.endsWith('.part')));
  const controller = new AbortController();
  controller.abort(new Error('cancelled fixture'));
  await assert.rejects(setup.save({ signal: controller.signal }), /cancelled fixture/);
});

test('native replay omits injected metadata and attachment content without inventing time', async t => {
  const setup = await fixture(t);
  await prepareManaged(setup);
  const previousCli = process.env.WEACON_ANTIGRAVITY_CLI;
  const executable = path.join(setup.home, 'agy.mjs');
  await fs.copyFile(fileURLToPath(new URL('./fixtures/antigravity-cli.mjs', import.meta.url)), executable);
  await fs.chmod(executable, 0o700);
  process.env.WEACON_ANTIGRAVITY_CLI = executable;
  t.after(() => {
    if (previousCli === undefined) delete process.env.WEACON_ANTIGRAVITY_CLI;
    else process.env.WEACON_ANTIGRAVITY_CLI = previousCli;
  });
  const update = (sessionUpdate, content, messageId = 'user') => ({ sessionUpdate, content, messageId });
  await fs.mkdir(path.join(setup.home, 'native'));
  await fs.writeFile(path.join(setup.home, 'native', `${setup.scope.sessionId}.json`), JSON.stringify({ messages: [
    update('user_message_chunk', { type: 'text', text: 'Use the project skill: /private/SKILL.md\n<weacon-chat-session title="secret">/private/history.jsonl</weacon-chat-session>\n\nUser text' }),
    update('user_message_chunk', { type: 'resource_link', name: 'private name', uri: 'file:///private/attachment' }),
    update('agent_thought_chunk', { type: 'text', text: 'private thoughts' }, 'thought'),
    update('agent_message_chunk', { type: 'text', text: 'Assistant text' }, 'assistant'),
  ] }));
  await setup.save();
  assert.deepEqual((await setup.messages()).slice(1), [{ role: 'user', text: 'User text' }, { role: 'assistant', text: 'Assistant text' }]);
});

test('registered local transcript validates owner-bound Task, Chat, and native row identity', async t => {
  const setup = await fixture(t);
  const { taskId, chatId, sessionId } = setup.scope;
  const providerHome = path.join(setup.home, '.gemini', 'antigravity-cli');
  const transcriptPath = antigravityTranscriptPath(providerHome, sessionId);
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const native = (type, source, content, index, nativeId = sessionId) => JSON.stringify({ type, source, content, step_index: index,
    status: 'DONE', created_at: timestamp, conversationId: nativeId }) + '\n';
  await fs.writeFile(transcriptPath, [native('USER_INPUT', 'SYSTEM', 'private context', 0),
    native('USER_INPUT', 'USER_EXPLICIT', 'Local user', 1), native('PLANNER_RESPONSE', 'MODEL', 'Local answer', 2)].join(''));
  configureHome('antigravity', providerHome, true);
  const locator = registerLocator({ eventId: randomUUID(), provider: 'antigravity', providerHome, providerHomeKey: homeKey('antigravity', providerHome),
    bindingFingerprint: fingerprint(), cwd: setup.home, sessionId, event: 'Stop', transcriptPath, observedAt: timestamp });
  saveLocator({ ...locator, taskId, chatId });
  const localSession = { locatorId: locator.locatorId };
  await setup.save({ localSession });
  const expected = [{ role: 'user', text: 'Local user', createdAt: timestamp }, { role: 'assistant', text: 'Local answer', createdAt: timestamp }];
  assert.deepEqual((await setup.messages()).slice(1), expected);

  const { runAction } = await import('../dist/actions/index.js');
  const { resolveChatSessionMention } = await import('../dist/actions/chat-session-transfer.js');
  const transferId = `antigravity-${randomUUID()}`;
  const format = 'antigravity-history-v1';
  const transfer = async (operation, fields) => {
    const reply = await runAction({ type: 'chat-session-transfer', payload: { operation, chatId: transferId, ...fields } });
    assert.equal(reply.ok, true, reply.error);
    return reply.result;
  };
  const descriptor = await transfer('export-init', { provider: 'antigravity', format, sourceChatId: chatId, taskId, sessionId, localSession });
  const { byteSize, sha256 } = descriptor;
  await transfer('upload-init', { provider: 'antigravity', format, sourceChatId: chatId, sourceTaskId: taskId, sourceSessionId: sessionId, byteSize, sha256 });
  const { dataBase64 } = await transfer('export-read', { format, offset: 0, length: byteSize });
  await transfer('upload-chunk', { offset: 0, dataBase64 });
  await transfer('upload-complete');
  await transfer('export-cleanup', { format });
  const mention = { kind: 'chat', chatId, taskId, sessionId, provider: 'antigravity', source: 'downloaded', transferId };
  const file = resolveChatSessionMention(mention);
  assert.deepEqual(JSON.parse((await fs.readFile(file, 'utf8')).trimEnd().split('\n')[1]), expected[0]);
  assert.throws(() => resolveChatSessionMention({ ...mention, chatId: randomUUID() }), /identity mismatch/);

  await assert.rejects(setup.save({ localSession, taskId: randomUUID() }), /Task 不匹配/);
  await assert.rejects(setup.save({ localSession, chatId: randomUUID() }), /本地会话身份无效或已失效/);
  await fs.appendFile(transcriptPath, native('USER_INPUT', 'USER_EXPLICIT', 'another session', 3, randomUUID()));
  await assert.rejects(setup.save({ localSession }), /历史记录与被引用对话不匹配/);
  assert.deepEqual((await setup.messages()).slice(1), expected);
});
