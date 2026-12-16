import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as mentions from '../app/lib/chatMentions.mjs';
import { replacePastedTaskChatUrl } from '../app/lib/chatMentionPaste.mjs';
import { resolveLinkedChatMention } from '../module/tasks/chat-mention-resolution.mjs';

const chatId = '96461245-a2ba-4a37-a375-bab56d90e026';
const targetId = 'b674d079-418d-499b-8b46-c587bce591bb';
const reference = (id = chatId) => ({ kind: 'chat', chatId: id, token: `@chat:${id}` });
const stale = reference();
const load = (file, modules = {}, globals = {}) => {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const injectionControl = { captureSubagentInjectionPause: (_id, value) => value, dispatchUserTurn: (_id, dispatch) => dispatch() };
  modules['../tasks/subagent-injection-control'] ??= injectionControl;
  modules['./subagent-injection-control'] ??= injectionControl;
  modules['@/module/tasks/subagent-injection-control'] ??= injectionControl;
  modules['@/module/tasks/chat-request-identity'] ??= { chatRequestIdentity: (_request, browserIdentity) => browserIdentity(), chatRequestOrchestrator: async () => undefined, chatRequestCanAuthorizeOwnerTurn: () => false, chatRequestSource: () => 'web', chatRequestOrigin: () => undefined };
  modules['@/module/tasks/chat-message-origin'] ??= { resolveMessageOrigins: async () => new Map() };
  modules['@/module/tasks/chat-message-attributions'] ??= { recordMessageAttribution: async () => {}, attributeChatEvents: async (_chatId, events) => events, messageActor: async () => undefined };
  modules['./chat-message-attributions'] ??= modules['@/module/tasks/chat-message-attributions'];
  const exports = {};
  new Function('exports', 'require', ...Object.keys(globals), code)(exports, (name) => {
    if (name.endsWith('/chatMentions.mjs')) return mentions;
    return modules[name] ?? {};
  }, ...Object.values(globals));
  return exports;
};

test('matches full chat tokens, including punctuation, but not longer IDs or embedded URLs', () => {
  for (const text of [stale.token, `参考（${stale.token}）。`, `参考 ${stale.token}\n`, `参考 ${stale.token}: 分析报错`]) {
    assert.equal(mentions.hasChatMentionToken(text, chatId), true, text);
    assert.deepEqual(mentions.pruneChatMentions(text, [stale]), [stale]);
  }
  for (const text of [`${stale.token}extra`, `${stale.token}-extra`, `${stale.token}_extra`, `https://example.test/${stale.token}`, '继续']) {
    assert.equal(mentions.hasChatMentionToken(text, chatId), false, text);
    assert.deepEqual(mentions.pruneChatMentions(text, [stale]), []);
  }
});

test('drops stale or mismatched chat metadata and preserves legacy, file and Skill semantics', () => {
  const file = { kind: 'file', token: '@src/a.ts', path: 'src/a.ts' };
  const skill = { kind: 'skill', token: '/skill', name: 'skill' };
  const legacy = { kind: 'chat', chatId: targetId };
  const input = [null, stale, { ...stale, token: '@chat:other' }, reference(targetId), legacy, file, skill];
  assert.deepEqual(mentions.pruneChatMentions(reference(targetId).token, input), [reference(targetId), legacy, file, skill]);
  assert.doesNotThrow(() => mentions.assertNoSelfChatMention('继续', [stale], chatId));
  assert.doesNotThrow(() => mentions.assertNoSelfChatMention(stale.token, [], chatId));
  assert.throws(() => mentions.assertNoSelfChatMention(stale.token, [stale], chatId), { code: 'CHAT_SELF_REFERENCE', status: 400 });
  assert.throws(() => mentions.assertNoSelfChatMention('继续', [{ kind: 'chat', chatId }], chatId), { code: 'CHAT_SELF_REFERENCE' });
});

function composerFixture(storage = new Map()) {
  const slots = [];
  let cursor = 0, effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(value) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = value;
      return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useMemo(fn, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { deps, value: fn() };
      return slots[i].value;
    },
    useRef(value) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: value };
      return slots[i];
    },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) effects.push(() => { slots[i] = { deps }; fn(); });
    },
  };
  const api = load('app/tasks-chat-composer-state.ts', { react }, { window: { localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key),
  } } });
  const render = (id = chatId) => {
    cursor = 0; effects = [];
    const draft = api.useChatComposerDraft('task', id);
    for (const effect of effects) effect();
    return draft;
  };
  const flush = (id = chatId) => { render(id); render(id); return render(id); };
  return { render, flush, storage };
}

test('deleting or editing a token clears its metadata immediately and persists a clean draft', () => {
  const f = composerFixture();
  let draft = f.flush();
  draft.setInput(stale.token); draft.setSelectedMentions([stale]);
  draft = f.flush();
  assert.deepEqual(draft.selectedMentions, [stale]);
  draft.setInput(`${stale.token}-changed`);
  assert.deepEqual(f.render().selectedMentions, []);
  draft = f.flush();
  assert.deepEqual(JSON.parse([...f.storage.values()][0]).mentions, []);
  draft.setInput(stale.token);
  assert.deepEqual(f.flush().selectedMentions, [], 'deleted metadata must not reappear on retyping');
});

test('old drafts and restored failed messages are cleaned without losing text or images', () => {
  const key = `weacon:chat-composer-draft:v1:task:${chatId}`;
  const resources = [{ resourceId: 'image' }];
  const f = composerFixture(new Map([[key, JSON.stringify({ input: '继续', mentions: [stale], resources })]]));
  let draft = f.flush();
  assert.equal(draft.input, '继续');
  assert.deepEqual(draft.selectedResources, resources);
  assert.deepEqual(draft.selectedMentions, []);
  draft.setInput('修改后重发'); draft.setSelectedMentions([stale]);
  draft = f.flush();
  assert.equal(draft.input, '修改后重发');
  assert.deepEqual(draft.selectedMentions, []);
  draft = f.flush(targetId);
  assert.equal(draft.input, '');
  draft = f.flush(chatId);
  assert.equal(draft.input, '修改后重发');
  assert.deepEqual(draft.selectedResources, resources);
});

test('an accepted queue submission clears only its unchanged draft', () => {
  const f = composerFixture();
  let draft = f.flush();
  draft.setInput('第一条');
  draft = f.flush();
  const snapshot = (value) => ({
    input: value.input, resources: value.selectedResources, mentions: value.selectedMentions,
    collaborationTarget: value.collaborationTarget,
  });
  const submitted = snapshot(draft);
  const clearSubmitted = draft.clearMatchingDraft;
  draft.setInput('第二条');
  draft = f.flush();
  assert.equal(clearSubmitted(submitted), false);
  assert.equal(draft.input, '第二条');
  assert.equal(draft.clearMatchingDraft(snapshot(draft)), true);
  assert.equal(f.flush().input, '');
});

function routeFixture(file, children = [], options = {}) {
  const sent = [], queued = [], downloaded = [], lookedUp = [], probes = [];
  const noop = async () => {};
  const chat = { chat_id: chatId, task_id: 'task', owner_sso_id: 'owner', provider: 'codex', session_id: 'session', title: 'existing', settings_json: '{}', ...options.consumer };
  const sourceTask = { task_id: 'task', agent_id: 'source' };
  const targetTask = { task_id: 'target', agent_id: 'remote', ...options.targetTask };
  const modules = {
    'node:crypto': crypto,
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/agents/access': { DevboxAccessError: class extends Error {}, requireDevboxUse: noop },
    '@/module/tasks/registry': {
      getChatForOperator: async () => chat,
      getTaskForChatOwner: async (_owner, id) => id === 'task' ? sourceTask : targetTask,
      getChatForViewer: async (_owner, id) => { lookedUp.push(id); return { chat_id: id, task_id: 'target', owner_sso_id: 'owner', session_id: 'target-session', provider: 'codex', ...options.target }; },
      touchChatUserMessage: noop,
    },
    '@/module/tasks/app-server': { chatSettings: () => ({}) },
    '@/module/tasks/setup-readiness': { blockingSetupFailure: () => null },
    '@/module/tasks/subagent-policy': { prepareSubagentTurn: async () => false },
    '@/module/tasks/resources': { resolveReadyResources: async () => [], markResourcesUsed: noop },
    '@/module/tasks/providers': { isAppServerProvider: () => true, providerAction: () => 'task-chat-send-codex' },
    '@/module/tasks/chat-mention-resolution.mjs': { resolveLinkedChatMention },
    '@/module/tasks/chat-session-transfer': { downloadChatSession: async (input) => {
      downloaded.push(input);
      await input.assertSourceActive?.();
      return { snapshotAt: '2026-10-28T00:00:00Z' };
    } },
    '@/module/tasks/chat-working-directory-settings': { saveChatWorkingDirectory: noop },
    '@/module/agents/registry': { dispatchAction: async (id, action) => {
      if (action.type === 'aiagent-capabilities') {
        probes.push(id);
        return { ok: true, body: { ok: true, result: options.capabilities?.[id] ?? { chatSessionGroups: 1, antigravityChatReferences: 1 } } };
      }
      sent.push(action); return { ok: true, status: 200, body: {} };
    } },
    '@/module/tasks/chat-message-queue': { enqueueChatMessage: async (input) => queued.push(input), drainChatMessageQueue: noop },
    '@/module/analytics/events': { analyticsEventId: () => 'event', recordAnalyticsBestEffort: noop, markAnalyticsEventSucceededBestEffort: noop },
  };
  modules['@/module/tasks/linked-chat-sessions'] = load('module/tasks/linked-chat-sessions.ts', {
    'node:crypto': crypto,
    '../local-chats': { getLocalChatBinding: async () => options.readLocalBinding ? options.readLocalBinding() : options.localBinding },
    '../agents/registry': modules['@/module/agents/registry'],
    '../rds': { queryWeaconRows: async () => children },
    './registry': modules['@/module/tasks/registry'],
    './chat-mention-resolution.mjs': { resolveLinkedChatMention },
    './chat-session-transfer': modules['@/module/tasks/chat-session-transfer'],
  });
  const api = load(file, modules);
  const post = (text, refs, extra = {}) => api.POST({ json: async () => ({ chatId, text, mentions: refs, ...extra }) }, { params: { chatId } });
  return { post, sent, queued, downloaded, lookedUp, probes };
}

for (const [kind, file] of [['direct', 'app/api/tasks/chat/send/route.ts'], ['queue', 'app/api/tasks/chat/[chatId]/queue/route.ts']]) {
  test(`${kind} send removes stale references before any lookup, transfer or queue insert`, async () => {
    const f = routeFixture(file);
    const result = await f.post('继续', [stale]);
    assert.equal(result.body.ok, true);
    assert.deepEqual(f.lookedUp, []);
    assert.deepEqual(f.downloaded, []);
    const payload = kind === 'direct' ? f.sent[0].payload : f.queued[0].payload;
    assert.deepEqual(payload.mentions, []);
  });
  test(`${kind} send permits self tokens in logs without reference metadata`, async () => {
    const f = routeFixture(file);
    const text = `检查这个日志：\n\`\`\`json\n${JSON.stringify({ token: stale.token, mentions: [] })}\n\`\`\``;
    const result = await f.post(text, []);
    assert.equal(result.body.ok, true);
    const payload = kind === 'direct' ? f.sent[0].payload : f.queued[0].payload;
    assert.equal(payload.text, text);
    assert.deepEqual(payload.mentions, []);
    assert.deepEqual(f.lookedUp, []);
    assert.deepEqual(f.downloaded, []);
  });
  test(`${kind} send rejects structured self references and preserves the queue`, async () => {
    const f = routeFixture(file);
    const result = await f.post(stale.token, [stale]);
    assert.equal(result.status, 400);
    assert.equal(result.body.code, 'CHAT_SELF_REFERENCE');
    assert.deepEqual([...f.sent, ...f.queued, ...f.downloaded], []);
  });
}

test('a retained cross-device reference is resolved and downloaded on normal send', async () => {
  const f = routeFixture('app/api/tasks/chat/send/route.ts');
  assert.equal((await f.post(`${reference(targetId).token}: 分析报错`, [reference(targetId)])).body.ok, true);
  assert.deepEqual(f.lookedUp, [targetId]);
  assert.equal(f.downloaded.length, 1);
  assert.equal(f.sent[0].payload.mentions[0].source, 'downloaded');
});

test('normal send dispatches a single main reference containing all server-resolved subchat sessions', async () => {
  const child = { chat_id: 'child-chat', task_id: 'target', owner_sso_id: 'owner',
    session_id: 'child-session', provider: 'pi', parent_chat_id: targetId, title: '子会话' };
  const f = routeFixture('app/api/tasks/chat/send/route.ts', [child]);
  const result = await f.post(reference(targetId).token, [reference(targetId)]);
  assert.equal(result.body.ok, true);
  assert.deepEqual(f.downloaded.map((item) => item.chatId), [targetId, child.chat_id]);
  const refs = f.sent[0].payload.mentions;
  assert.equal(refs.length, 1, 'automatic children belong to the root reference, without extra user tokens');
  assert.equal(refs[0].subchats[0].chatId, child.chat_id);
  assert.equal(refs[0].subchats[0].provider, 'pi');
  assert.equal(refs[0].subchats[0].parentChatId, targetId);
});

test('a pasted Antigravity URL becomes a scoped reference on the same DevBox', async () => {
  const f = routeFixture('app/api/tasks/chat/send/route.ts', [], {
    consumer: { provider: 'antigravity' }, target: { provider: 'antigravity' }, targetTask: { agent_id: 'source' },
  });
  const pasted = replacePastedTaskChatUrl({ input: '@', selectionStart: 1, selectionEnd: 1,
    pastedText: `https://example.test/weacon/tasks?task=${chatId}&chat=${targetId}` });
  const result = await f.post(pasted.nextInput, [{ ...reference(pasted.chatId), transferId: 'client-id', localSession: { locatorId: 'client-locator' } }]);
  assert.equal(result.body.ok, true);
  assert.deepEqual(f.probes, ['source']);
  assert.equal(f.downloaded.length, 1);
  const transfer = f.downloaded[0];
  assert.equal(transfer.sourceAgentId, transfer.targetAgentId);
  assert.match(transfer.transferId, /^antigravity-[0-9a-f-]{36}$/);
  assert.equal(transfer.localSession, undefined);
  const mention = f.sent[0].payload.mentions[0];
  assert.equal(mention.provider, 'antigravity');
  assert.equal(mention.source, 'downloaded');
  assert.equal(mention.transferId, transfer.transferId);
  assert.equal(mention.localSession, undefined);
  assert.equal((await f.post(pasted.nextInput, [reference(pasted.chatId)])).body.ok, true);
  assert.notEqual(f.downloaded[1].transferId, transfer.transferId);
});

test('Antigravity reference groups transfer prepared children and retain children without a session', async () => {
  const children = [
    { chat_id: 'child-chat', task_id: 'target', owner_sso_id: 'owner', session_id: 'child-session', provider: 'antigravity', parent_chat_id: targetId },
    { chat_id: 'unstarted-child', task_id: 'target', owner_sso_id: 'owner', session_id: null, provider: 'antigravity', parent_chat_id: targetId },
  ];
  const f = routeFixture('app/api/tasks/chat/send/route.ts', children);
  assert.equal((await f.post(reference(targetId).token, [reference(targetId)])).body.ok, true);
  assert.deepEqual(f.probes, ['source', 'remote']);
  assert.deepEqual(f.downloaded.map((item) => item.chatId), [targetId, 'child-chat']);
  const [ready, unstarted] = f.sent[0].payload.mentions[0].subchats;
  assert.equal(ready.transferId, f.downloaded[1].transferId);
  assert.equal(unstarted.sessionId, null);
  assert.equal(unstarted.transferId, undefined);
});

test('Antigravity references require support on both DevBoxes before copying history or dispatching a turn', async () => {
  for (const [id, label] of [['source', '当前'], ['remote', '来源']]) {
    const f = routeFixture('app/api/tasks/chat/send/route.ts', [], {
      target: { provider: 'antigravity' }, capabilities: { [id]: {} },
    });
    const result = await f.post(reference(targetId).token, [reference(targetId)]);
    assert.equal(result.body.ok, false);
    assert.match(result.body.error, new RegExp(`${label} DevBox Agent.*请升级 weacon-agent`));
    assert.deepEqual([...f.sent, ...f.downloaded], []);
  }
});

test('registered terminal references use only the matching visible Antigravity binding', async () => {
  const localBinding = { task_id: 'target', agent_id: 'source', owner_sso_id: 'owner', provider: 'antigravity',
    native_session_id: 'target-session', locator_id: 'registered', provider_home_key: 'registered-home' };
  const options = { target: { provider: 'antigravity', chat_kind: 'local-chat' },
    targetTask: { workspace_kind: 'local', agent_id: 'source' }, localBinding };
  const f = routeFixture('app/api/tasks/chat/send/route.ts', [], options);
  assert.equal((await f.post(reference(targetId).token, [reference(targetId)])).body.ok, true);
  assert.deepEqual(f.probes, ['source']);
  assert.equal(f.downloaded[0].sourceAgentId, f.downloaded[0].targetAgentId);
  assert.deepEqual(f.downloaded[0].localSession, { locatorId: 'registered', providerHomeKey: 'registered-home', sessionId: 'target-session' });
  assert.equal(f.sent[0].payload.mentions[0].localSession, undefined);
  for (const binding of [{ ...localBinding, hidden_at: 'now' }, { ...localBinding, native_session_id: 'wrong' }, undefined]) {
    const invalid = routeFixture('app/api/tasks/chat/send/route.ts', [], { ...options, localBinding: binding });
    assert.match((await invalid.post(reference(targetId).token, [reference(targetId)])).body.error, /本地会话绑定已失效/);
    assert.deepEqual([...invalid.probes, ...invalid.sent, ...invalid.downloaded], []);
  }
  let reads = 0;
  const rebound = routeFixture('app/api/tasks/chat/send/route.ts', [], { ...options,
    readLocalBinding: () => ++reads === 1 ? localBinding : { ...localBinding, locator_id: 'new-locator' } });
  const result = await rebound.post(reference(targetId).token, [reference(targetId)]);
  assert.match(result.body.error, /本地会话绑定已变化/);
  assert.equal(reads, 2);
  assert.deepEqual(rebound.sent, []);
});

test('Antigravity snapshots use scoped transfer operations and recycle incomplete copies', async () => {
  const transferId = `antigravity-${crypto.randomUUID()}`;
  const scope = { sourceChatId: targetId, taskId: 'source-task', sessionId: 'source-session', format: 'antigravity-history-v1' };
  const localSession = { locatorId: 'locator', providerHomeKey: 'home', sessionId: scope.sessionId };
  const input = { sourceAgentId: 'remote', targetAgentId: 'local', chatId: targetId, taskId: scope.taskId,
    sessionId: scope.sessionId, provider: 'antigravity', transferId, localSession };
  const descriptor = { byteSize: 3, sha256: 'a'.repeat(64), format: scope.format, provider: 'antigravity' };
  const calls = [];
  let exportResult = descriptor, failAt;
  const { downloadChatSession } = load('module/tasks/chat-session-transfer.ts', { '../agents/registry': {
    dispatchAction: async (agentId, action) => {
      const { operation } = action.payload;
      calls.push({ agentId, ...action.payload });
      if (operation === failAt) return { ok: false, body: { ok: false, error: 'transport failed' } };
      const result = { 'export-init': exportResult, 'upload-init': { nextOffset: 0 },
        'export-read': { dataBase64: 'YWJj' }, 'upload-chunk': { nextOffset: 3 } }[operation] ?? {};
      return { ok: true, body: { ok: true, result } };
    },
  } });
  await assert.rejects(downloadChatSession({ ...input, transferId: undefined }), /独立传输 ID/);
  assert.deepEqual(calls, []);
  assert.equal((await downloadChatSession(input)).format, scope.format);
  assert.deepEqual(calls, [
    { agentId: 'remote', operation: 'export-init', chatId: transferId, provider: 'antigravity', ...scope, localSession },
    { agentId: 'local', operation: 'upload-init', chatId: transferId, ...descriptor, sourceChatId: targetId,
      sourceTaskId: scope.taskId, sourceSessionId: scope.sessionId },
    { agentId: 'remote', operation: 'export-read', chatId: transferId, offset: 0, length: 3, format: scope.format },
    { agentId: 'local', operation: 'upload-chunk', chatId: transferId, offset: 0, dataBase64: 'YWJj' },
    { agentId: 'local', operation: 'upload-complete', chatId: transferId },
    { agentId: 'remote', operation: 'export-cleanup', chatId: transferId, format: scope.format },
  ]);
  calls.length = 0;
  exportResult = { ...descriptor, format: 'old-format' };
  await assert.rejects(downloadChatSession(input), /无效的 Antigravity 会话快照/);
  assert.deepEqual(calls.map((call) => call.operation), ['export-init', 'export-cleanup']);
  calls.length = 0;
  exportResult = descriptor;
  await assert.rejects(downloadChatSession({ ...input, assertSourceActive: async () => { throw new Error('source revoked'); } }), /source revoked/);
  assert.deepEqual(calls.map((call) => call.operation), ['export-init', 'export-cleanup']);
  calls.length = 0;
  failAt = 'upload-chunk';
  await assert.rejects(downloadChatSession(input), /transport failed/);
  assert.deepEqual(calls.slice(-2), [
    { agentId: 'remote', operation: 'export-cleanup', chatId: transferId, format: scope.format },
    { agentId: 'local', operation: 'cleanup-transfer', chatId: transferId },
  ]);
});

function retryFixture(overrides = {}) {
  const row = { id: 1, chat_id: chatId, owner_sso_id: 'owner', status: 'failed', dispatched_at: null,
    last_error: mentions.SELF_CHAT_REFERENCE_ERROR,
    payload_json: JSON.stringify({ text: '继续', mentions: [stale], resourceIds: ['image'], fullAccess: false }), ...overrides };
  const writes = [];
  const tx = {
    queryOne: async (_sql, args) => args[0] === row.owner_sso_id && args[1] === row.chat_id && ['failed', 'dispatch_unknown'].includes(row.status) ? structuredClone(row) : null,
    execute: async (sql, args) => {
      writes.push({ sql, args });
      if (sql.includes('payload_json =')) row.payload_json = args[0];
      else { row.status = 'queued'; row.last_error = null; }
      return { affectedRows: 1 };
    },
  };
  const api = load('module/tasks/chat-queue-retry.ts');
  return { row, writes, retry: (owner = 'owner') => api.retryChatMessageInTransaction(tx, owner, chatId, 'message') };
}

test('legacy self-validation failures are repaired before retry, retaining images and settings', async () => {
  const f = retryFixture();
  assert.equal(await f.retry(), true);
  assert.equal(f.row.status, 'queued');
  assert.deepEqual(JSON.parse(f.row.payload_json), { text: '继续', mentions: [], resourceIds: ['image'], fullAccess: false });
  assert.equal(await f.retry(), false, 'a concurrent retry must not reclaim the queued row');
});

test('explicit self references remain failed for editing and cannot be retried by another owner', async () => {
  const f = retryFixture({ payload_json: { text: stale.token, mentions: [stale], resourceIds: [] } });
  assert.equal(await f.retry('other-owner'), false);
  await assert.rejects(f.retry(), { code: 'CHAT_SELF_REFERENCE' });
  assert.deepEqual(f.writes, []);
  assert.equal(f.row.status, 'failed');
});

test('retry never rewrites unknown, previously dispatched or unrelated failed payloads', async () => {
  for (const overrides of [{ status: 'dispatch_unknown' }, { dispatched_at: '2026-10-26' }, { last_error: 'capacity' }]) {
    const f = retryFixture(overrides);
    const original = f.row.payload_json;
    assert.equal(await f.retry(), true);
    assert.equal(f.row.payload_json, original);
    assert.equal(f.writes.length, 1);
  }
});

function drainFixture(text, refs, status = 'queued', prepared = []) {
  const row = { id: 1, action_id: crypto.randomUUID(), chat_id: crypto.randomUUID(), status,
    payload_json: { text, mentions: refs, resourceIds: [] } };
  const dispatched = [];
  const tx = {
    queryOne: async (sql) => {
      if (sql.includes("status IN ('dispatching'")) return ['failed', 'dispatch_unknown', 'running', 'steering'].includes(row.status) ? row : null;
      return row.status === 'queued' ? row : null;
    },
    execute: async (sql) => { if (sql.includes("SET status = 'dispatching'")) row.status = 'dispatching'; return { affectedRows: 1 }; },
  };
  const noop = async () => {};
  const api = load('module/tasks/chat-message-queue.ts', {
    'node:crypto': crypto,
    '../rds': { withWeaconTransaction: (fn) => fn(tx), executeWeacon: async (sql, args) => {
      if (sql.includes("SET status = 'running'")) row.status = 'running';
      else { row.status = args[0]; row.last_error = args[1]; }
      return { affectedRows: 1 };
    } },
    '../rds/schema': { ensureChatMessageQueueSchema: noop },
    './registry': {
      getChatById: async () => ({ chat_id: row.chat_id, owner_sso_id: 'owner', task_id: 'task', session_id: 'session', provider: 'claude-code' }),
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent' }), touchChatUserMessage: noop,
    },
    '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_id, action) => { dispatched.push(action); return { ok: true }; } },
    './app-server': { chatSettings: () => ({}) },
    './providers': { providerAction: () => 'task-chat-send' },
    './resources': { resolveReadyResources: async () => [], markResourcesUsed: noop },
    './subagent-policy': { prepareSubagentTurn: async () => false },
    './turn-context': { queuedTurnContext: async () => null },
    './linked-chat-sessions': { prepareLinkedChatMentions: async ({ targetChatIds }) => {
      assert.deepEqual(targetChatIds, prepared.map((row) => row.chatId)); return prepared;
    } },
  });
  return { row, dispatched, drain: () => api.drainChatMessageQueue(row.chat_id) };
}

test('old queued payloads are cleaned again at dispatch and failed/unknown rows still block FIFO', async () => {
  const f = drainFixture('继续', [stale]);
  await f.drain();
  assert.equal(f.row.status, 'running');
  assert.deepEqual(f.dispatched[0].payload.mentions, []);
  for (const status of ['failed', 'dispatch_unknown']) {
    const blocked = drainFixture('继续', [], status);
    await blocked.drain();
    assert.equal(blocked.row.status, status);
    assert.deepEqual(blocked.dispatched, []);
  }
});

test('queue dispatch preserves the freshly prepared nested sessions although only the main token is present', async () => {
  const prepared = [{ kind: 'chat', chatId: targetId, provider: 'codex', source: 'downloaded',
    subchats: [{ chatId: 'child-chat', provider: 'antigravity', source: 'downloaded', parentChatId: targetId,
      sessionId: 'child-session', transferId: `antigravity-${crypto.randomUUID()}` }] }];
  const f = drainFixture(reference(targetId).token, [reference(targetId)], 'queued', prepared);
  await f.drain();
  assert.equal(f.row.status, 'running');
  assert.deepEqual(f.dispatched[0].payload.mentions, prepared);
});

test('a self reference discovered in an old queued payload fails before Provider I/O', async () => {
  const f = drainFixture('', []);
  f.row.payload_json.text = `继续 @chat:${f.row.chat_id}`;
  f.row.payload_json.mentions = [reference(f.row.chat_id)];
  await f.drain();
  assert.equal(f.row.status, 'failed');
  assert.equal(f.row.last_error, mentions.SELF_CHAT_REFERENCE_ERROR);
  assert.deepEqual(f.dispatched, []);
});

test('an old queued log containing a self token without metadata remains ordinary text', async () => {
  const f = drainFixture('', []);
  f.row.payload_json.text = `日志里的 token 是 @chat:${f.row.chat_id}`;
  await f.drain();
  assert.equal(f.row.status, 'running');
  assert.equal(f.dispatched[0].payload.text, f.row.payload_json.text);
  assert.deepEqual(f.dispatched[0].payload.mentions, []);
});

for (const [panel, selector, option] of [
  ['tasks-app-server-chat-panel.tsx', 'selectMention', { kind: 'chat', chatId }],
  ['tasks-claude-chat-panel.tsx', 'selectOption', { type: 'mention', mention: { kind: 'chat', chatId } }],
]) {
  const source = fs.readFileSync(new URL(`../app/${panel}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(panel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const callback = (name, bindings) => {
    let body;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) body = node.initializer.arguments[0].getText(ast);
      ts.forEachChild(node, visit);
    };
    visit(ast);
    assert.ok(body);
    const compiled = ts.transpileModule(`const callback = ${body};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    return new Function(...Object.keys(bindings), `${compiled}; return callback;`)(...Object.values(bindings));
  };
  test(`${panel} rejects selecting and pasting the current chat without altering the draft`, () => {
    const notices = [];
    const bindings = { chatId, SELF_CHAT_REFERENCE_ERROR: mentions.SELF_CHAT_REFERENCE_ERROR, message: { info: (value) => notices.push(value) },
      input: '@', replacePastedTaskChatUrl: () => ({ chatId }), setInput: assert.fail, setSelectedMentions: assert.fail };
    callback(selector, bindings)(option);
    let prevented = false;
    callback('handleComposerPaste', bindings)({ currentTarget: { selectionStart: 1, selectionEnd: 1 },
      clipboardData: { getData: () => 'https://example.test/' }, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(notices, [mentions.SELF_CHAT_REFERENCE_ERROR, mentions.SELF_CHAT_REFERENCE_ERROR]);
  });
}
