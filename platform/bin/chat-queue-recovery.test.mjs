import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as mentions from '../app/lib/chatMentions.mjs';
import * as devboxTarget from '../app/lib/chatDevboxTarget.mjs';

const load = (file, modules, globals = {}) => {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
  } }).outputText;
  modules['@/module/tasks/chat-request-identity'] ??= { chatRequestIdentity: (_request, browserIdentity) => browserIdentity(), chatRequestSource: () => 'web', chatRequestOrigin: () => undefined };
  modules['@/module/tasks/chat-message-origin'] ??= { resolveMessageOrigins: async () => new Map() };
  modules['@/module/tasks/chat-message-attributions'] ??= { recordMessageAttribution: async () => {}, attributeChatEvents: async (_chatId, events) => events, messageActor: async () => undefined };
  modules['./chat-message-attributions'] ??= modules['@/module/tasks/chat-message-attributions'];
  const exports = {};
  new Function('exports', 'require', ...Object.keys(globals), compiled)(
    exports, (name) => modules[name] ?? {}, ...Object.values(globals),
  );
  return exports;
};

const componentFile = 'app/components/ChatMessageQueue.tsx';
const queueModules = (react) => ({
  react,
  '../lib/chatMentions.mjs': mentions,
  '../lib/chatDevboxTarget.mjs': devboxTarget,
  './ChatAgentMention': { ChatAgentMentionText: ({ text }) => text },
  './ChatMessageOrigin': { ChatMessageOrigin: () => null },
  '@ant-design/icons': Object.fromEntries(['DeleteOutlined', 'EnterOutlined', 'LoadingOutlined', 'PaperClipOutlined', 'RedoOutlined']
    .map((name) => [name, () => React.createElement('i')])),
  antd: {
    Tooltip: ({ title, children }) => React.createElement('span', { title }, children),
    Typography: { Text: ({ children }) => React.createElement('span', {}, children) },
  },
  '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
  '@/theme/tokens': { getSemantic: () => ({}), radius: { sm: 4 }, space: { 1: 4, 2: 8 }, typography: { fontSize: { xs: 11, sm: 13 } } },
  '../lib/basePath': { withBase: (path) => path },
});

test('unknown delivery shows a history-check warning and no retry or restore guidance', () => {
  const { ChatMessageQueue } = load(componentFile, queueModules(React), { React });
  for (const error of ['派发超时', null]) {
    const html = renderToStaticMarkup(React.createElement(ChatMessageQueue, {
      items: [{ id: 'unknown', text: '执行任务', status: 'dispatch_unknown', blocked: true, error }],
      onRemove: () => {}, onRetry: () => {},
    }));
    assert.match(html, /请先核对对话历史，勿重复发送/);
    assert.match(html, /不会停止远端消息，也不会移回输入框/);
    assert.doesNotMatch(html, /移回输入框修改|取消排队；输入框为空|重试队列/);
  }
});

test('a definite failure retains retry and draft editing guidance', () => {
  const { ChatMessageQueue } = load(componentFile, queueModules(React), { React });
  const html = renderToStaticMarkup(React.createElement(ChatMessageQueue, {
    items: [{ id: 'failed', text: '执行任务', status: 'failed', blocked: true, error: '不能在会话中引用自身' }],
    onRemove: () => {}, onRetry: () => {},
  }));
  assert.match(html, /重试队列中的第 1 条消息/);
  assert.match(html, /移回输入框修改/);
});

test('a locally submitted queue row shows immediate feedback without mutation controls', () => {
  const { ChatMessageQueue } = load(componentFile, queueModules(React), { React });
  const html = renderToStaticMarkup(React.createElement(ChatMessageQueue, {
    items: [{ id: 'submitting', text: '刚提交的正文', status: 'submitting' }],
    onRemove: () => {}, onRetry: () => {}, onInject: () => {},
  }));
  assert.match(html, /刚提交的正文/);
  assert.match(html, /发送中/);
  assert.doesNotMatch(html, /<button/);
});

function hookFixture(status, { legacyResponse = false, failRefresh = false, deleteStatus, post } = {}) {
  const slots = [];
  const calls = [];
  let cursor = 0, effects = [], deleted = false, serverStatus = status;
  let queueResponse;
  const row = { id: 'message', text: '保留正文', resources: [{ resourceId: 'image' }], status };
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { value: fn, deps };
      return slots[i].value;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  const fetch = async (path, options) => {
    calls.push({ path, method: options?.method });
    const url = new URL(path, 'http://test');
    if (options?.method === 'POST') {
      const item = JSON.parse(options.body);
      return post ? post(item) : { ok: true, status: 202, json: async () => ({ ok: true, messageId: item.id }) };
    }
    if (options?.method === 'DELETE') {
      if (deleteStatus) return { ok: false, status: deleteStatus, json: async () => ({ ok: false, error: '拒绝删除队列消息' }) };
      const restore = url.searchParams.get('restoreDraft') === '1';
      if (restore && serverStatus === 'dispatch_unknown') return {
        ok: false, status: 409, json: async () => ({ ok: false, error: '消息状态已变化，请核对对话历史' }),
      };
      deleted = true;
      return { ok: true, status: 200, json: async () => ({ ok: true, ...(legacyResponse ? {} : { restoreDraft: restore }) }) };
    }
    if (failRefresh && deleted) throw new Error('read unavailable');
    return { ok: true, status: 200, json: async () => queueResponse?.()
      ?? { ok: true, items: deleted || !serverStatus ? [] : [{ ...row, status: serverStatus }] } };
  };
  const window = { localStorage: { getItem: () => null, removeItem: () => {} }, setInterval: () => 1, clearInterval: () => {} };
  const api = load(componentFile, queueModules(react), { window, fetch });
  const render = () => {
    cursor = 0; effects = [];
    const hook = api.usePersistentChatMessageQueue('chat');
    for (const effect of effects) effect();
    return hook;
  };
  const ready = async () => { render(); await new Promise((resolve) => setImmediate(resolve)); return render(); };
  return {
    ready, render, calls, row, project: api.projectChatQueueFeedback,
    setServerStatus: (value) => { serverStatus = value; },
    setQueueResponse: (response) => { queueResponse = response; },
  };
}

test('an idle submission stays in the transcript across queue snapshots until its live prompt arrives', async () => {
  const post = Promise.withResolvers();
  const read = Promise.withResolvers();
  const f = hookFixture(undefined, { post: () => post.promise });
  const hook = await f.ready();
  const item = { id: 'new-message', text: '刚提交的正文', resources: [{ resourceId: 'image' }] };
  f.setQueueResponse(() => read.promise);
  let settled = false;
  const submitting = hook.enqueue(item, true).then(() => { settled = true; });
  let current = f.render();
  assert.deepEqual(current.pending.map(({ item, showInTimeline }) => ({ item, showInTimeline })), [{ item, showInTimeline: true }]);
  assert.deepEqual(f.project(current.items, current.pending, []).timelinePending, [item]);

  post.resolve({ ok: true, status: 202, json: async () => ({ ok: true, messageId: item.id }) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, true, 'the composer can clear as soon as POST succeeds');
  assert.equal(f.render().pending[0].item.id, item.id);

  const authoritative = { ...item, actionId: 'dispatch-action', status: 'queued' };
  read.resolve({ ok: true, items: [authoritative] });
  await submitting;
  await new Promise((resolve) => setImmediate(resolve));
  current = f.render();
  const projected = f.project(current.items, current.pending, []);
  assert.deepEqual(projected.queueItems, []);
  assert.deepEqual(projected.timelinePending, [item]);

  const started = { kind: 'user', actionId: authoritative.actionId, text: item.text };
  const confirmed = f.project(current.items, current.pending, [started]);
  assert.deepEqual(confirmed.confirmedIds, [item.id], 'the queue row can link the action before its tracked receipt arrives');
  assert.deepEqual(confirmed.queueItems, []);
  assert.deepEqual(confirmed.timelinePending, []);

  f.setQueueResponse(() => ({ ok: true, items: [], tracked: [{ id: item.id, actionId: authoritative.actionId, status: 'dispatching' }] }));
  await current.refresh();
  current = f.render();
  assert.deepEqual(f.project(current.items, current.pending, []).timelinePending, [item]);
  assert.deepEqual(f.project(current.items, current.pending, [started]).confirmedIds, [item.id]);
});

test('submissions with a real queue wait or error retain their queue controls', () => {
  const { project } = hookFixture();
  const item = { id: 'submitted', text: '正文' };
  const queued = { ...item, status: 'queued' };
  const pending = { item, showInTimeline: true };
  for (const [rows, submission] of [
    [[queued], { ...pending, showInTimeline: false }],
    [[{ id: 'earlier', text: '其他消息', status: 'queued' }, queued], pending],
    [[{ ...queued, error: 'active-turn:主对话执行中' }], pending],
    [[{ ...queued, blocked: true, error: '附件不可用' }], pending],
    [[{ ...queued, status: 'dispatch_unknown', blocked: true }], pending],
    [[{ ...queued, status: 'failed', blocked: true }], pending],
  ]) {
    const feedback = project(rows, [submission], []);
    assert.deepEqual(feedback.queueItems, rows);
    assert.deepEqual(feedback.timelinePending, []);
  }
});

test('an absent queue item stays visible until an exact timeline identity confirms it', async () => {
  const f = hookFixture();
  const hook = await f.ready();
  const item = { id: 'submitted', text: '相同内容' };
  await hook.enqueue(item);
  const { items, pending, forgetPending } = f.render();
  const other = { kind: 'user', actionId: 'other-action', text: item.text, clientMessageIds: ['other-message'] };
  const stillPending = f.project(items, pending, [other]);
  assert.deepEqual(stillPending.queueItems.map(({ id }) => id), [item.id]);
  assert.deepEqual(stillPending.timelinePending, []);
  assert.deepEqual([...stillPending.confirmedIds], []);

  const confirmed = { ...other, actionId: 'actual-action', clientMessageIds: [item.id] };
  const staleQueueItems = [{ ...item, status: 'queued' }, { id: 'another', text: item.text, status: 'queued' }];
  assert.deepEqual([...f.project(staleQueueItems, pending, [{ ...confirmed, localSubmission: true }]).confirmedIds], []);
  const projected = f.project(staleQueueItems, pending, [other, confirmed]);
  assert.deepEqual(projected.queueItems, [staleQueueItems[1]]);
  assert.deepEqual(projected.timelinePending, []);
  assert.deepEqual([...projected.confirmedIds], [item.id]);
  forgetPending(projected.confirmedIds);
  assert.deepEqual(f.render().pending, []);
});

test('tracked dispatch metadata preserves feedback until a terminal queue state is received', async () => {
  for (const status of ['cancelled', 'failed']) {
    const f = hookFixture();
    const hook = await f.ready();
    const item = { id: 'submitted', text: '正文' };
    const actionId = 'dispatch-action';
    f.setQueueResponse(() => ({ ok: true, items: [], tracked: [{ id: item.id, actionId, status: 'dispatching' }] }));
    await hook.enqueue(item, true);
    await new Promise((resolve) => setImmediate(resolve));
    let current = f.render();
    assert.equal(current.pending[0].actionId, actionId);
    assert.equal(f.project(current.items, current.pending, []).timelinePending[0].id, item.id);
    const started = { kind: 'user', actionId, text: item.text };
    assert.deepEqual([...f.project(current.items, current.pending, [started]).confirmedIds], [item.id]);

    f.setQueueResponse(() => ({ ok: true, items: [], tracked: [{ id: item.id, actionId, status: 'succeeded' }] }));
    await current.refresh();
    current = f.render();
    const completed = f.project(current.items, current.pending, []);
    assert.equal(completed.completedSubmissionId, item.id);
    assert.deepEqual(completed.timelinePending, [{ ...item, completed: true }]);
    assert.equal(f.project(current.items, current.pending, [started]).completedSubmissionId, undefined);

    f.setQueueResponse(() => ({ ok: true, items: [], tracked: [{ id: item.id, actionId, status }] }));
    await current.refresh();
    current = f.render();
    assert.deepEqual(current.pending, []);
  }
});

function traexFeedbackFixture() {
  const actionId = 'native-traex:thread';
  const submittedAt = Date.parse('2025-01-01T00:00:01.000Z');
  const completedAt = Date.parse('2025-01-01T00:00:03.000Z');
  const item = { id: 'submitted', text: '相同内容', resources: [{ resourceId: 'a' }, { resourceId: 'b' }] };
  const pending = {
    item,
    showInTimeline: true,
    actionId: 'dispatch-action',
    completed: true,
    traexHistory: { actionId, existingKeys: new Set(['before-submit']), submittedAt, completedAt },
  };
  const message = {
    key: 'new-native-user', kind: 'user', actionId, native: true, text: ` ${item.text} `,
    occurredAt: '2025-01-01T00:00:02.000Z', resources: [...item.resources].reverse(),
  };
  const { projectChatQueueFeedback: project } = load(componentFile, queueModules(React), { React });
  return { project, pending, message };
}

test('one new ID-less TraeX history message takes over the matching completed queue bubble', () => {
  const { project, pending, message } = traexFeedbackFixture();
  const result = project([], [pending], [{ ...message, key: 'before-submit' }, message]);
  assert.deepEqual(result.confirmedIds, [pending.item.id]);
  assert.deepEqual(result.matchedHistoryKeys, [message.key]);
  assert.deepEqual(result.timelinePending, []);
  assert.equal(result.completedSubmissionId, undefined);
});

test('TraeX text matching keeps the bubble until one eligible history message exists', () => {
  const { project, pending, message } = traexFeedbackFixture();
  for (const [reason, changes] of [
    ['seen before submission', { key: 'before-submit' }],
    ['recorded before submission', { occurredAt: '2025-01-01T00:00:00.999Z' }],
    ['recorded after completion', { occurredAt: '2025-01-01T00:00:03.001Z' }],
    ['different native session', { actionId: 'native-traex:other-thread' }],
    ['live rather than native', { native: false }],
    ['contains a different client ID', { clientMessageIds: ['another-client'] }],
    ['contains a different native ID', { nativeMessageIds: ['another-native'] }],
    ['different text', { text: `${message.text.trim()}!` }],
    ['different attachments', { resources: [{ resourceId: 'a' }, { resourceId: 'c' }] }],
  ]) {
    const result = project([], [pending], [{ ...message, ...changes }]);
    assert.deepEqual(result.confirmedIds, [], reason);
    assert.deepEqual(result.timelinePending, [{ ...pending.item, completed: true }], reason);
  }

  const unfinished = project([], [{ ...pending, completed: false }], [message]);
  assert.deepEqual(unfinished.confirmedIds, []);
  assert.deepEqual(unfinished.timelinePending, [pending.item]);

  const multipleCandidates = project([], [pending], [message, { ...message, key: 'another-native-user' }]);
  assert.deepEqual(multipleCandidates.confirmedIds, []);
  assert.deepEqual(multipleCandidates.timelinePending, [{ ...pending.item, completed: true }]);

  const otherSubmission = { ...pending, item: { ...pending.item, id: 'another-submission' } };
  const competingSubmissions = project([], [pending, otherSubmission], [message]);
  assert.deepEqual(competingSubmissions.confirmedIds, []);
  assert.deepEqual(competingSubmissions.timelinePending.map(({ id }) => id), [pending.item.id, otherSubmission.item.id]);
});

test('TraeX queue tracking preserves the baseline and excludes history already matched to another submission', async () => {
  const f = hookFixture();
  const hook = await f.ready();
  const baseline = { actionId: 'native-traex:thread', existingKeys: new Set(['before-submit']) };
  const first = { id: 'first', text: '第一条消息' };
  const second = { id: 'second', text: '第二条消息' };
  f.setQueueResponse(() => ({ ok: true, items: [], tracked: [{ id: first.id, actionId: 'dispatch-action', status: 'succeeded' }] }));
  await hook.enqueue(first, true, baseline);
  await hook.enqueue(second, true, baseline);
  await new Promise((resolve) => setImmediate(resolve));
  let current = f.render();
  const receipt = current.pending.find((entry) => entry.item.id === first.id);
  assert.equal(receipt.completed, true);
  assert.ok(receipt.traexHistory.submittedAt <= receipt.traexHistory.completedAt);
  const history = [{ key: 'matched-user', kind: 'user', actionId: baseline.actionId, native: true, text: first.text,
    occurredAt: new Date(receipt.traexHistory.submittedAt).toISOString() }];
  const result = f.project(current.items, current.pending, history);
  assert.deepEqual(result.confirmedIds, [first.id]);
  current.forgetPending(result.confirmedIds, result.matchedHistoryKeys);
  current = f.render();
  assert.deepEqual(current.pending.map(({ item }) => item.id), [second.id]);
  assert.deepEqual(current.pending[0].traexHistory.existingKeys, new Set(['before-submit', 'matched-user']));
  assert.deepEqual(baseline.existingKeys, new Set(['before-submit']));
});

test('a late queue read cannot resurrect a settled submission', async () => {
  const f = hookFixture();
  const hook = await f.ready();
  const item = { id: 'submitted', text: '正文' };
  await hook.enqueue(item);

  const olderRead = Promise.withResolvers();
  f.setQueueResponse(() => olderRead.promise);
  const olderRefresh = hook.refresh();
  await new Promise((resolve) => setImmediate(resolve));

  f.setQueueResponse(() => ({ ok: true, items: [], tracked: [{ id: item.id, actionId: 'dispatch-action', status: 'cancelled' }] }));
  await hook.refresh();
  olderRead.resolve({ ok: true, items: [{ ...item, status: 'queued' }] });
  await olderRefresh;

  const { items, pending } = f.render();
  assert.deepEqual(f.project(items, pending, []).queueItems, []);
});

test('enqueue rejection removes its pending feedback and releases the original error', async () => {
  const post = Promise.withResolvers();
  const f = hookFixture(undefined, { post: () => post.promise });
  const hook = await f.ready();
  const submitting = hook.enqueue({ id: 'rejected', text: '仍可编辑的正文' });
  assert.equal(f.render().pending[0].item.id, 'rejected');
  post.resolve({ ok: false, status: 422, json: async () => ({ ok: false, error: '拒绝提交' }) });
  await assert.rejects(submitting, /拒绝提交/);
  assert.deepEqual(f.render().pending, []);
});

test('removing unknown delivery never restores its text/images or creates another send', async () => {
  const f = hookFixture('dispatch_unknown');
  const hook = await f.ready();
  assert.equal(await hook.remove('message'), undefined);
  assert.ok(f.calls.some((call) => call.method === 'DELETE' && call.path.endsWith('restoreDraft=0')));
  assert.equal(f.calls.filter((call) => call.method === 'POST' || call.method === 'PATCH').length, 0);
});

test('queued/failed drafts restore only on an explicit server receipt, even if the follow-up read fails', async () => {
  for (const status of ['queued', 'failed']) {
    const f = hookFixture(status, { failRefresh: true });
    assert.deepEqual(await (await f.ready()).remove('message'), f.row);
    assert.ok(f.calls.some((call) => call.method === 'DELETE' && call.path.endsWith('restoreDraft=1')));
    const legacy = hookFixture(status, { legacyResponse: true });
    assert.equal(await (await legacy.ready()).remove('message'), undefined, 'missing receipt is not proof of safe restoration');
  }
});

test('stale browser state cannot restore a message that became unknown before deletion', async () => {
  const f = hookFixture('failed');
  const hook = await f.ready();
  f.setServerStatus('dispatch_unknown');
  await assert.rejects(hook.remove('message'), /状态已变化/);
  assert.equal(f.render().items[0].status, 'dispatch_unknown');
});

test('automatic recovery always requests proof, even when a fresh poll shows unknown delivery', async () => {
  const f = hookFixture('failed');
  const stale = (await f.ready()).items[0];
  f.setServerStatus('dispatch_unknown');
  await f.render().refresh();
  await assert.rejects(f.render().remove('message', stale), /状态已变化/);
  assert.ok(f.calls.filter((call) => call.method === 'DELETE').every((call) => call.path.endsWith('restoreDraft=1')));
});

test('mutation rejection throws and preserves the queued message instead of restoring a draft', async () => {
  for (const deleteStatus of [400, 403, 500]) {
    const f = hookFixture('failed', { deleteStatus });
    await assert.rejects((await f.ready()).remove('message'), /拒绝删除队列消息/);
    assert.deepEqual(f.render().items, [f.row]);
    assert.equal(f.calls.filter((call) => call.method === 'POST' || call.method === 'PATCH').length, 0);
  }
});

test('GET tracks only requested queue IDs within the authorized chat', async () => {
  const messageId = crypto.randomUUID();
  const tracked = [{ id: messageId, actionId: crypto.randomUUID(), status: 'dispatching' }];
  const lookups = [];
  const route = load('app/api/tasks/chat/[chatId]/queue/route.ts', {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/module/auth': { parseSession: () => ({ ssoId: 'viewer' }) },
    '@/module/tasks/registry': { getChatForOperator: async (_viewer, chatId) => chatId === 'shared-chat' ? { owner_sso_id: 'owner' } : null },
    '@/module/tasks/chat-message-queue': {
      listChatMessageQueue: async () => [],
      listTrackedChatMessageStatuses: async (...args) => { lookups.push(args); return tracked; },
    },
  });
  const get = (chatId, query = '') => route.GET(new Request(`http://test/queue${query}`), { params: { chatId } });
  assert.deepEqual((await get('shared-chat')).body, { ok: true, items: [] });
  assert.equal((await get('private-chat', `?track=${messageId}`)).status, 404);
  assert.deepEqual(lookups, []);
  const result = await get('shared-chat', `?track=${messageId}&track=${messageId}&track=invalid`);
  assert.deepEqual(result.body, { ok: true, items: [], tracked });
  assert.deepEqual(lookups, [['owner', 'shared-chat', [messageId]]]);
});

function cancelFixture(status) {
  const row = { status };
  const writes = [];
  const api = load('module/tasks/chat-message-queue.ts', {
    'node:crypto': crypto,
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
    '../rds': {
      withWeaconTransaction: async () => null,
      executeWeacon: async (sql, args) => {
        writes.push({ sql, args });
        assert.match(sql, /AND \(\? = 0 OR status <> 'dispatch_unknown'\)/);
        const allowed = args[0] === 'owner' && ['queued', 'failed', 'dispatch_unknown'].includes(row.status)
          && (!args[3] || row.status !== 'dispatch_unknown');
        if (allowed) row.status = 'cancelled';
        return { affectedRows: allowed ? 1 : 0 };
      },
    },
  });
  const route = load('app/api/tasks/chat/[chatId]/queue/route.ts', {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/module/auth': { parseSession: () => ({ ssoId: 'owner' }) },
    '@/module/tasks/registry': { getChatForOperator: async () => ({ owner_sso_id: 'owner' }) },
    '@/module/tasks/chat-message-queue': api,
  });
  const chatId = crypto.randomUUID();
  return { row, writes, remove: (query) => route.DELETE(new Request(`http://test/queue?id=message${query}`), { params: { chatId } }) };
}

test('DELETE restoration proof is enforced atomically against the server row status', async () => {
  const unknown = cancelFixture('dispatch_unknown');
  const rejected = await unknown.remove('&restoreDraft=1');
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.restoreDraft, false);
  assert.equal(unknown.row.status, 'dispatch_unknown');
  for (const status of ['queued', 'failed']) {
    const f = cancelFixture(status);
    const result = await f.remove('&restoreDraft=1');
    assert.deepEqual(result.body, { ok: true, restoreDraft: true });
    assert.equal(f.row.status, 'cancelled');
  }
});

test('explicit removal and legacy DELETE remain compatible but do not authorize draft restoration', async () => {
  for (const query of ['', '&restoreDraft=0']) {
    const f = cancelFixture('dispatch_unknown');
    const result = await f.remove(query);
    assert.deepEqual(result.body, { ok: true, restoreDraft: false });
    assert.equal(f.row.status, 'cancelled');
  }
});
