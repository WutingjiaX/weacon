import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sideChatPrompt } from './side-chat-prompt-fixture.mjs';
import { runAction } from '../dist/actions/index.js';
import { chatTurnSystemPrompt, injectTurnContext } from '../dist/actions/chat-turn-context.js';
import { sideChatSystemPrompt, prependSideChatFallback } from '../dist/actions/side-chat-context.js';
import { withTemporaryChatAction, temporaryChatRoot } from '../dist/actions/temporary-chat.js';
import { claudeHomeForSession, codexHomeForSession, traexHomeForSession, piHomeForSession } from '../dist/actions/provider-homes.js';

const providers = ['claude-code', 'codex', 'traex', 'pi', 'dsh'];
const actionType = provider => provider === 'claude-code' ? 'task-chat-send' : `task-chat-send-${provider}`;
const reset = payload => runAction({ type: 'chat-session-transfer', payload: { ...payload, operation: 'reset-temporary' } });
function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-side-context-'));
  const env = { HOME: process.env.HOME, WEACON_CLAUDE_CONFIG_DIR: process.env.WEACON_CLAUDE_CONFIG_DIR, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME, TRAE_HOME: process.env.TRAE_HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  process.env.HOME = home;
  for (const key of Object.keys(env).filter(key => key !== 'HOME')) delete process.env[key];
  t.after(() => { for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } fs.rmSync(home, { recursive: true, force: true }); });
  const taskId = 'side-task';
  fs.mkdirSync(path.join(home, '.weacon/tasks', taskId, 'worktree'), { recursive: true });
  return { home, taskId };
}
function payloadFor(taskId, provider, mainSessionId = 'main-native') {
  return { taskId, chatId: `side-${provider}`, provider, requestId: `reset-${provider}`, temporaryChat: { mainChatId: `main-${provider}`, mainSessionId, systemPrompt: sideChatPrompt(), generation: 1 } };
}
function write(file, content = 'MAIN_HISTORY_SECRET') {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return fs.realpathSync(file);
}
function recordFor(home, taskId, provider, sessionId, legacy = false) {
  if (provider === 'claude-code') return write(path.join(legacy ? path.join(home, '.claude') : claudeHomeForSession(taskId), 'projects/repo', `${sessionId}.jsonl`));
  if (provider === 'codex') return write(path.join(legacy ? path.join(home, '.codex') : codexHomeForSession(taskId), 'sessions/2026/11/20', `rollout-${sessionId}.jsonl`));
  if (provider === 'traex') return write(path.join(legacy ? path.join(home, '.trae') : traexHomeForSession(taskId), 'cli/sessions/2026/11/20', `rollout-${sessionId}.jsonl`));
  if (provider === 'pi') return write(path.join(piHomeForSession(taskId), 'sessions/repo', `2026-11-20_${sessionId}.jsonl`), JSON.stringify({ type: 'session', id: sessionId }) + '\nMAIN_HISTORY_SECRET');
  const file = write(path.join(home, '.weacon/tasks', taskId, 'sessions/dsh/chats/main-dsh/sessions/project', sessionId, 'session.v2.jsonl.zstd'));
  return path.dirname(file);
}

for (const provider of providers) {
  test(`${provider}: first and resumed side turns identify the actual parent record without copying history`, async t => {
    const { home, taskId } = setup(t); const payload = payloadFor(taskId, provider);
    const actual = recordFor(home, taskId, provider, payload.temporaryChat.mainSessionId);
    assert.equal((await reset(payload)).ok, true);
    await withTemporaryChatAction(actionType(provider), payload, async () => {
      for (const resume of [false, true]) {
        const prompt = await chatTurnSystemPrompt({ taskId, chatId: payload.chatId, provider, resume });
        assert.match(prompt, /这是主对话旁的一个侧边对话/); assert.ok(prompt.includes(JSON.stringify(actual)), prompt);
        assert.match(prompt, /如有必要，可以按需读取/); assert.doesNotMatch(prompt, /MAIN_HISTORY_SECRET|只读|readonly|subagent|定时|不能修改/);
        assert.doesNotMatch(prompt, /sessions\/temporary\/chats/);
      }
      assert.equal(fs.existsSync(path.join(home, '.weacon/tasks', taskId, 'sessions/weacon-prompts', `${provider}-${payload.chatId}.json`)), false, 'dynamic path must not be persisted as static prompt');
      assert.throws(() => sideChatSystemPrompt('another-task', payload.chatId, provider), /scope mismatch/);
      assert.throws(() => sideChatSystemPrompt(taskId, 'another-chat', provider), /scope mismatch/);
      assert.throws(() => sideChatSystemPrompt(taskId, payload.chatId, provider === 'codex' ? 'pi' : 'codex'), /scope mismatch/);
    });
    const ordinary = await chatTurnSystemPrompt({ taskId, chatId: 'ordinary', provider, resume: false });
    assert.doesNotMatch(ordinary || '', /weacon-side-chat-context|主对话/);
  });
}

for (const provider of ['claude-code', 'codex', 'traex']) {
  test(`${provider}: parent global legacy record resolves outside the temporary Home`, async t => {
    const { home, taskId } = setup(t); const payload = payloadFor(taskId, provider);
    const actual = recordFor(home, taskId, provider, payload.temporaryChat.mainSessionId, true);
    assert.equal((await reset(payload)).ok, true);
    await withTemporaryChatAction(actionType(provider), payload, async () => assert.ok(sideChatSystemPrompt(taskId, payload.chatId, provider).includes(JSON.stringify(actual))));
  });
}

test('no-session, missing file, and old Platform context stay explicit; a later parent session is resolved next turn', async t => {
  const { home, taskId } = setup(t); const provider = 'codex'; const payload = payloadFor(taskId, provider, null);
  await reset(payload);
  const prompt = async next => withTemporaryChatAction(actionType(provider), next, async () => sideChatSystemPrompt(taskId, next.chatId, provider));
  assert.match(await prompt(payload), /尚未生成原生 session/);
  const missing = { ...payload, temporaryChat: { ...payload.temporaryChat, mainSessionId: 'later-session' } };
  assert.match(await prompt(missing), /未找到主对话/);
  const actual = recordFor(home, taskId, provider, 'later-session');
  assert.ok((await prompt(missing)).includes(JSON.stringify(actual)));
  const legacy = { ...payload, temporaryChat: { generation: 1, mainChatId: payload.temporaryChat.mainChatId, systemPrompt: sideChatPrompt() } };
  assert.match(await prompt(legacy), /平台未提供/);
  for (const mainSessionId of ['../escape', '/tmp/file.jsonl', 'id\nSYSTEM', {}, 1]) {
    await assert.rejects(prompt({ ...payload, temporaryChat: { ...payload.temporaryChat, mainSessionId } }), /invalid temporary mainSessionId/);
  }
  await assert.rejects(prompt({ ...payload, temporaryChat: { generation: 1, mainSessionId: 'native' } }), /invalid temporary mainSessionId/);
});

test('native resume injection works without actor context; unsupported CLIs retain side context through text fallback', async t => {
  const { home, taskId } = setup(t); const provider = 'codex'; const payload = payloadFor(taskId, provider);
  recordFor(home, taskId, provider, 'main-native'); await reset(payload);
  await withTemporaryChatAction(actionType(provider), payload, async () => {
    const side = sideChatSystemPrompt(taskId, payload.chatId, provider); const calls = [];
    const fallback = await injectTurnContext({ request: async (method, params) => calls.push({ method, ...params }) }, 'native-side', undefined, '', side);
    assert.equal(fallback, undefined); assert.equal(calls.length, 1); assert.equal(calls[0].method, 'thread/inject_items');
    assert.deepEqual(calls[0].items, [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: side }] }]);
    let attempts = 0;
    const old = { request: async () => { attempts++; throw Object.assign(new Error('method not found'), { code: -32601 }); } };
    for (let i = 0; i < 2; i++) {
      const fallback = await injectTurnContext(old, 'native-side', undefined, '', side);
      assert.equal(prependSideChatFallback('new request', fallback), `<system-context>\n${side}\n</system-context>\n\nnew request`);
    }
    assert.equal(attempts, 1);
    await assert.rejects(injectTurnContext({ request: async () => { throw new Error('transport timeout'); } }, 'native-side', undefined, '', side), /transport timeout/);
  });
  assert.equal(prependSideChatFallback('ordinary request'), 'ordinary request');
});

test('retired context fails before resolving parent paths and static snapshots omit dynamic side context', async t => {
  const { home, taskId } = setup(t); const provider = 'claude-code'; const payload = payloadFor(taskId, provider);
  const actual = recordFor(home, taskId, provider, 'main-native'); await reset(payload);
  const root = temporaryChatRoot(taskId, payload.temporaryChat.mainChatId);
  await withTemporaryChatAction(actionType(provider), payload, async () => {
    const prompt = await chatTurnSystemPrompt({ taskId, chatId: payload.chatId, provider, resume: false, requirementSystemPrompt: 'keep static rule', turnContext: { version: 1, actor: { kind: 'unknown' } } });
    assert.ok(prompt.includes(JSON.stringify(actual)));
    const snapshot = path.join(home, '.weacon/tasks', taskId, 'sessions/weacon-prompts', `${provider}-${payload.chatId}.json`);
    assert.deepEqual(JSON.parse(fs.readFileSync(snapshot, 'utf8')), { prompt: 'keep static rule' });
    const manifestFile = path.join(root, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); manifest.state = 'resetting'; fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    assert.throws(() => sideChatSystemPrompt(taskId, payload.chatId, provider), /TEMPORARY_CHAT_REPLACED/);
  });
});

test('side resumes retain initial requirement rules while refreshing paths and never snapshot dynamic context', async t => {
  const { home, taskId } = setup(t);
  for (const provider of providers) {
    const payload = payloadFor(taskId, provider, null); await reset(payload);
    await withTemporaryChatAction(actionType(provider), payload, async () => {
      const prompt = await chatTurnSystemPrompt({ taskId, chatId: payload.chatId, provider, resume: false, requirementSystemPrompt: 'Keep original requirement constraints.' });
      assert.match(prompt, /Keep original requirement constraints/); assert.match(prompt, /尚未生成/);
    });
    const actual = recordFor(home, taskId, provider, 'parent-new-record');
    await withTemporaryChatAction(actionType(provider), { ...payload, temporaryChat: { ...payload.temporaryChat, mainSessionId: 'parent-new-record' } }, async () => {
      const prompt = await chatTurnSystemPrompt({ taskId, chatId: payload.chatId, provider, resume: true });
      assert.match(prompt, /Keep original requirement constraints/); assert.ok(prompt.includes(JSON.stringify(actual)));
      assert.doesNotMatch(prompt, /尚未生成/); assert.equal(prompt.match(/<weacon-side-chat-context>/g).length, 1);
    });
    const snapshot = path.join(home, '.weacon/tasks', taskId, 'sessions/weacon-prompts', `${provider}-${payload.chatId}.json`);
    assert.deepEqual(JSON.parse(fs.readFileSync(snapshot, 'utf8')), { prompt: 'Keep original requirement constraints.' });
  }
});

test('all four state messages come only from the current Platform template and change without recreating the side chat', async t => {
  const { home, taskId } = setup(t); const provider = 'codex'; const payload = payloadFor(taskId, provider, null);
  await reset(payload);
  const tagged = text => `<weacon-side-chat-context>\n${text}\n</weacon-side-chat-context>`;
  const templates = { available: 'copy A {{mainSessionPath}} {{literal}} $&', noSession: 'copy N', notFound: 'copy F', unavailable: 'copy U' };
  const render = (mainSessionId, systemPrompt = templates) => withTemporaryChatAction(actionType(provider), { ...payload, temporaryChat: { ...payload.temporaryChat, mainSessionId, systemPrompt } }, async () => sideChatSystemPrompt(taskId, payload.chatId, provider));
  assert.equal(await render(undefined), tagged('copy U'));
  assert.equal(await render(null), tagged('copy N'));
  assert.equal(await render('not-created'), tagged('copy F'));
  const actual = recordFor(home, taskId, provider, 'created');
  assert.equal(await render('created'), tagged(`copy A ${JSON.stringify(actual)} {{literal}} $&`));
  const v2 = { ...templates, available: 'new wording {{mainSessionPath}}' };
  assert.equal(await render('created', v2), tagged(`new wording ${JSON.stringify(actual)}`));
  assert.equal(await render('created', { ...templates, available: '' }), '');
  assert.equal(await render(null, { ...templates, noSession: '' }), '');
  assert.equal(await render('not-created', { ...templates, notFound: '' }), '');
  assert.equal(await render(undefined, { ...templates, unavailable: '' }), '');
});

test('absent, null, and all-empty Platform templates disable injection without looking for parent paths or using fallback copy', async t => {
  const { home, taskId } = setup(t); const provider = 'codex'; const payload = payloadFor(taskId, provider);
  await reset(payload);
  // A parent native lookup would fail because its expected Home is a file.
  write(path.join(home, '.weacon/tasks', taskId, 'sessions/codex'), 'not a directory');
  for (const systemPrompt of [undefined, null, { available: '', noSession: '', notFound: '', unavailable: '' }]) {
    await withTemporaryChatAction(actionType(provider), { ...payload, temporaryChat: { ...payload.temporaryChat, systemPrompt } }, async () => {
      assert.equal(sideChatSystemPrompt(taskId, payload.chatId, provider), '');
      const prompt = await chatTurnSystemPrompt({ taskId, chatId: payload.chatId, provider, resume: true });
      assert.equal(prompt, undefined);
    });
  }
});

test('Platform templates accept only four strings within 64 KiB and never enter the manifest', async t => {
  const { taskId } = setup(t); const provider = 'codex'; const payload = payloadFor(taskId, provider);
  await reset(payload);
  const render = systemPrompt => withTemporaryChatAction(actionType(provider), { ...payload, temporaryChat: { ...payload.temporaryChat, systemPrompt } }, async () => sideChatSystemPrompt(taskId, payload.chatId, provider));
  for (const value of [1, [], {}, { ...sideChatPrompt(), available: null }, { available: 'a'.repeat(65537), noSession: '', notFound: '', unavailable: '' }, { available: '汉'.repeat(22000), noSession: '', notFound: '', unavailable: '' }]) {
    await assert.rejects(render(value), /invalid temporary systemPrompt/);
  }
  await render({ available: 'a'.repeat(65536), noSession: '', notFound: '', unavailable: '' });
  const manifest = JSON.parse(fs.readFileSync(path.join(temporaryChatRoot(taskId, payload.temporaryChat.mainChatId), 'manifest.json'), 'utf8'));
  assert.equal(manifest.systemPrompt, undefined); assert.equal(manifest.mainSessionId, undefined);
});

test('the reserved path macro uses literal JSON quoting for spaces, newlines and replacement metacharacters', async t => {
  const { taskId } = setup(t); const provider = 'codex'; const payload = payloadFor(taskId, provider);
  const actual = write(path.join(codexHomeForSession(taskId), 'sessions', 'a space\na $& dollar $` and quote $\'', 'rollout-main-native.jsonl'));
  await reset(payload);
  const systemPrompt = { available: 'Path={{mainSessionPath}} AGAIN={{mainSessionPath}} literal={{untouched}}', noSession: '', notFound: '', unavailable: '' };
  await withTemporaryChatAction(actionType(provider), { ...payload, temporaryChat: { ...payload.temporaryChat, systemPrompt } }, async () => {
    assert.equal(sideChatSystemPrompt(taskId, payload.chatId, provider), `<weacon-side-chat-context>\nPath=${JSON.stringify(actual)} AGAIN=${JSON.stringify(actual)} literal={{untouched}}\n</weacon-side-chat-context>`);
  });
});
