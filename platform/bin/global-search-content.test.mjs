import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as visibility from '../module/search/visibility.mjs';
import { shouldCreateCallbackNotification } from '../module/agents/notification-policy.mjs';

function load(file, modules) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}

const identity = { ssoId: 'viewer-sso', email: 'viewer@example.com', username: 'viewer' };
const row = (index = 0, agent = 'agent-a') => ({
  chat_id: `chat-${index}`, task_id: `task-${index}`, session_id: `session-${index}`,
  provider: 'codex', title: `Chat ${index}`, task_name: `Task ${index}`, agent_id: agent,
  agent_name: `DevBox ${agent}`, team_id: 9, accessible_requirement_id: null,
  workspace_kind: 'task', source_task_id: null, source_owner_sso_id: null,
  updated_at: new Date('2026-10-21T00:00:00Z'),
});
const outcome = (matches = [], extra = {}) => ({
  ok: true, status: 200, actionId: 'action', body: {
    ok: true, result: { searchVersion: 1, matches, ...extra },
  },
});

function fixture(rows, handler = async () => outcome(), finalRows = rows) {
  const reads = [], dispatches = [], probes = [];
  const { searchContent } = load('../module/search/content.ts', {
    'server-only': {},
    '../rds': { queryWeaconRows: async (sql, params) => {
      reads.push({ sql, params });
      return reads.length === 1 ? rows : finalRows;
    } },
    '../rds/schema': { ensureDevboxSharingSchema: async () => {}, localChatsSchemaAvailable: async () => false },
    '../teams/http': { teamActorIds: (actor) => [actor.email, actor.ssoId] },
    '../tasks/providers': { isChatProvider: (value) => ['codex', 'claude-code', 'traex', 'pi'].includes(value) },
    './visibility.mjs': visibility,
    '../agents/registry': { dispatchAction: async (agentId, action, options) => {
      (action.payload.sessions.length ? dispatches : probes).push({ agentId, action, options });
      return handler(agentId, action, options);
    } },
  });
  return { search: (query = 'needle', options) => searchContent(identity, query, options), reads, dispatches, probes };
}

test('capability probing never sends private queries to an old Agent and refreshes on process identity changes', async () => {
  const old = fixture([row()], async () => ({ ok: false, body: { error: 'unknown action type: chat-search' } }));
  const result = await old.search('private query');
  assert.equal(old.dispatches.length, 0);
  assert.equal(old.probes.length, 1);
  assert.equal(old.probes[0].action.payload.query, 'weacon-search-capability-probe');
  assert.match(result.warnings[0], /升级/);
  const current = row();
  const supported = fixture([current]);
  await supported.search();
  await supported.search();
  assert.equal(supported.probes.length, 1);
  current.agent_instance_id = 'new-process';
  await supported.search();
  assert.equal(supported.probes.length, 2);
});

test('content search sends only authorized metadata scope, never a browser path, and rechecks disclosure', async () => {
  const f = fixture([row()], async () => outcome([
    { chatId: 'chat-0', lineNumber: 8, snippet: 'tool output needle' },
    { chatId: 'not-authorized', lineNumber: 9, snippet: 'must not disclose' },
    { chatId: 'chat-0', lineNumber: -1, snippet: 'invalid' },
  ]));
  const result = await f.search('needle%_');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].snippet, 'tool output needle');
  assert.equal(result.results[0].href, '/tasks?task=task-0&chat=chat-0');
  assert.equal(result.results[0].teamId, undefined);
  assert.deepEqual(result.results[0].chat, { id: 'chat-0', title: 'Chat 0', taskId: 'task-0', taskName: 'Task 0',
    href: '/tasks?task=task-0&chat=chat-0' });
  assert.equal(result.results[0].lineNumber, 8);
  assert.equal(f.reads.length, 2);
  assert.match(f.reads[0].sql, /weacon_team_members/);
  assert.match(f.reads[1].sql, /chat.chat_id IN \(\?\)/);
  assert.ok(f.reads.every(({ params }) => params.includes(identity.ssoId) && params.includes(identity.email)));
  assert.equal(f.reads.some(({ sql }) => sql.includes('needle%_')), false);
  assert.deepEqual(f.dispatches[0].action, { type: 'chat-search', payload: {
    query: 'needle%_', limit: 30,
    sessions: [{ chatId: 'chat-0', taskId: 'task-0', sessionId: 'session-0', provider: 'codex' }],
  } });
  assert.equal(f.dispatches[0].options.persist, false);
  assert.equal(f.dispatches[0].options.affectsCircuitBreaker, false);
});

test('revoked permission and replaced provider sessions do not disclose in-flight snippets', async () => {
  const match = { chatId: 'chat-0', lineNumber: 1, snippet: 'private needle' };
  for (const after of [[], [{ ...row(), session_id: 'replaced-session' }], [{ ...row(), agent_id: 'another-agent' }]]) {
    const f = fixture([row()], async () => outcome([match]), after);
    assert.deepEqual((await f.search()).results, []);
  }
});

test('old agents, offline devices and incomplete scans produce visible warnings without hiding other machines', async () => {
  const f = fixture([row(0), row(1, 'old'), row(2, 'offline'), row(3, 'partial')], async (agent) => {
    if (agent === 'old') return { ok: false, status: 400, body: { error: 'unknown action type: chat-search' } };
    if (agent === 'offline') throw new Error('transport contains internal endpoint');
    if (agent === 'partial') return outcome([], { truncated: true, partialReason: 'deadline', missingSessions: 1 });
    return outcome([{ chatId: 'chat-0', lineNumber: 2, snippet: 'needle' }]);
  });
  const result = await f.search();
  assert.equal(result.results.length, 1);
  assert.equal(result.hasMore, true);
  assert.ok(result.warnings.some((text) => text.includes('升级 Weacon Agent')));
  assert.ok(result.warnings.some((text) => text.includes('检查连接')));
  assert.ok(result.warnings.some((text) => text.includes('未完成')));
  assert.equal(JSON.stringify(result).includes('internal endpoint'), false);
});

test('batching scans beyond the first 400 sessions without re-reading full provider history', async () => {
  const rows = Array.from({ length: 801 }, (_, index) => row(index));
  const f = fixture(rows);
  await f.search();
  assert.deepEqual(f.dispatches.map(({ action }) => action.payload.sessions.length), [400, 400, 1]);
});

test('agent fanout is bounded to four concurrent devices', async () => {
  let active = 0, peak = 0;
  const f = fixture(Array.from({ length: 9 }, (_, index) => row(index, `agent-${index}`)), async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return outcome();
  });
  await f.search();
  assert.equal(peak, 4);
  assert.equal(f.dispatches.length, 9);
});

test('cancelled requests launch no further work and late snippets are discarded', async () => {
  const controller = new AbortController();
  const before = fixture([row()]);
  controller.abort();
  await before.search('needle', { signal: controller.signal });
  assert.equal(before.reads.length, 0);
  const afterController = new AbortController();
  const after = fixture([row()], async () => {
    afterController.abort();
    return outcome([{ chatId: 'chat-0', lineNumber: 2, snippet: 'needle' }]);
  });
  assert.deepEqual((await after.search('needle', { signal: afterController.signal })).results, []);
});

test('feature and collaboration hits navigate to the visible workspace while storage scope stays native', async () => {
  const feature = { ...row(), workspace_kind: 'feature', accessible_requirement_id: 42 };
  const f = fixture([feature], async () => outcome([{ chatId: 'chat-0', lineNumber: 1, snippet: 'needle' }]));
  assert.equal((await f.search()).results[0].href, '/requirements?requirement=42&chat=chat-0');
  const inquiry = { ...row(), source_task_id: 'source-task', source_owner_sso_id: identity.ssoId };
  const g = fixture([inquiry], async () => outcome([{ chatId: 'chat-0', lineNumber: 1, snippet: 'needle' }]));
  assert.equal((await g.search()).results[0].href, '/tasks?task=source-task&chat=chat-0');
  assert.equal(g.dispatches[0].action.payload.sessions[0].taskId, 'task-0');
});

test('result caps are not reported as failures, snippets remain bounded and duplicate lines collapse', async () => {
  const f = fixture([row()], async () => outcome([
    { chatId: 'chat-0', lineNumber: 1, snippet: 'needle' + 'x'.repeat(1000) },
    { chatId: 'chat-0', lineNumber: 1, snippet: 'duplicate' },
    { chatId: 'chat-0', lineNumber: 2, snippet: 'needle\u0000' },
    { chatId: 'chat-0', lineNumber: 3, snippet: 'capped' },
  ], { truncated: true, partialReason: 'per-chat-limit,result-limit' }));
  const result = await f.search();
  assert.equal(result.hasMore, true);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].snippet.length, 600);
  assert.equal(result.results[1].snippet, 'needle');
});

test('search API validates source/category and query, requires identity and never caches responses', async () => {
  let authorized = false;
  const calls = [];
  const { GET } = load('../app/api/search/route.ts', {
    'next/headers': { cookies: () => ({ get: () => authorized ? { value: 'signed' } : undefined }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'weacon_session', parseSession: () => identity },
    '@/module/search/files': { searchFiles: async (...args) => { calls.push(['files', ...args]); return { results: [], hasMore: false, warnings: [] }; } },
    '@/module/search/content': { searchContent: async (...args) => { calls.push(['content', ...args]); return { results: [], hasMore: false, warnings: [] }; } },
    '@/module/search/metadata': { searchMetadata: async (...args) => { calls.push(['metadata', ...args]); return { results: [], hasMore: false, warnings: [] }; } },
  });
  const request = (query) => new Request(`http://localhost/weacon/api/search?${query}`);
  assert.equal((await GET(request('q=needle'))).status, 401);
  assert.equal((await GET(request('q=native-bob&type=session'))).status, 401);
  authorized = true;
  for (const params of ['q=x&type=invalid', 'q=x&type=task&source=content', 'q=x&type=session&source=content', 'q=x&type=message&source=metadata', 'q=x%00', `q=${'a'.repeat(201)}`]) {
    assert.equal((await GET(request(params))).status, 400);
  }
  assert.equal(calls.length, 0);
  const empty = await GET(request('q='));
  assert.deepEqual((await empty.json()).results, []);
  assert.equal(calls.length, 0);
  const result = await GET(request('q=%E7%99%BB%E5%BD%95&type=message&source=content'));
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  assert.equal(calls[0][0], 'content');
  assert.equal(calls[0][2], '登录');
  const session = await GET(request('q=native-bob&type=session'));
  assert.equal(session.status, 200);
  assert.equal(session.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(calls[1], ['metadata', identity, 'native-bob', 'session']);
  const longPath = '/tmp/' + 'x'.repeat(300);
  assert.equal((await GET(request(new URLSearchParams({ q: longPath, type: 'file' })))).status, 200);
  assert.equal(calls[2][0], 'files');
  assert.equal(calls[2][2], longPath);
  assert.equal((await GET(request('q=/tmp/x&type=task&source=files'))).status, 400);
});

test('all transports share audit redaction: no query, session paths, snippets or custom errors enter logs', () => {
  const logs = [];
  const { logRequest, logResponse } = load('../../weacon-agent/src/logger.ts', {
    'node:fs': {},
    './action-log-writer.js': { ActionLogWriter: class { stats = {}; enqueue(_file, text) { logs.push(JSON.parse(text)); } } },
    './action-log-data.js': load('../../weacon-agent/src/action-log-data.ts', {}),
    'node:path': path,
    './identity.js': { weaconHome: () => '/virtual-weacon-home' },
  });
  const request = { type: 'chat-search', actionId: 'search', payload: { query: 'private query', sessions: [{ taskId: 'private task' }] } };
  logRequest(request);
  logResponse(request, { ok: true, type: 'chat-search', result: { matches: [{ snippet: 'private snippet' }], scannedSessions: 1 } }, 10);
  logResponse(request, { ok: false, type: 'chat-search', error: 'private error' }, 10);
  assert.equal(logs[0].data.payload.sessionCount, 1);
  assert.equal(logs[1].data.result.matchCount, 1);
  assert.equal(JSON.stringify(logs).includes('private'), false);
  assert.equal(shouldCreateCallbackNotification({ actionType: 'chat-search', type: 'done', notify: true }), false);
});
