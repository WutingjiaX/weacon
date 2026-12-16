import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as providers from '../module/tasks/providers.ts';
function fixture(provider = 'claude-code', { operator = true, accepted = true } = {}) {
  const dispatches = []; const expiredCards = []; let machineChecks = 0;
  const modules = {
    'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } },
    '@/module/tasks/chat-request-identity': { chatRequestIdentity: (_request, browserIdentity) => browserIdentity(), chatRequestOrchestrator: async () => undefined, chatRequestCanAuthorizeOwnerTurn: () => false, chatRequestSource: () => 'web' },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'valid-session' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: 'initiator' }) },
    '@/module/tasks/claude': { getInteractiveChatContext: async () => {
      if (!operator) throw new Error('chat not found');
      return { chat: { chat_id: 'chat', owner_sso_id: 'target', session_id: 'session', provider, viewer_access: 'collaborator' }, task: { task_id: 'task', agent_id: 'private-agent' } };
    } },
    '@/module/agents/registry': { dispatchAction: async (_id, action) => {
      dispatches.push(action);
      const result = action.payload.operation === 'answer-interaction'
        ? { answered: accepted }
        : { pending: { requestId: 'question' }, active: true };
      return { ok: accepted, status: accepted ? 200 : 400, body: { ok: accepted, result } };
    } },
    '@/module/tasks/chat-steering': { queryChatSteering: async () => { throw new Error('must not query without DevBox access'); }, steeringReasonText: (reason) => reason },
    '@/module/agents/access': { requireDevboxUse: async () => { machineChecks++; throw new Error('DevBox 不存在或无权使用'); } },
    '@/module/tasks/app-server': { chatSettings: () => ({}) },
    '@/module/tasks/providers': providers,
    '@/module/lark/card-interactions': { expirePendingLarkAnswerCard: async (input) => { expiredCards.push(input); } },
  };
  const source = readFileSync(new URL('../app/api/tasks/chat/[chatId]/interaction/route.ts', import.meta.url), 'utf8');
  const exports = {};
  new Function('exports', 'require', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`); return modules[name];
  });
  return { api: exports, dispatches, expiredCards, checks: () => machineChecks };
}
const params = { params: { chatId: 'chat' } };
test('authorized collaborators can restore and answer questions on a private target DevBox', async () => {
  for (const provider of ['claude-code', 'codex', 'traex']) {
    const { api, dispatches, checks } = fixture(provider);
    const restored = await api.GET({ url: 'http://localhost/interaction' }, params);
    assert.equal(restored.status, 200); assert.equal(restored.body.pending.requestId, 'question');
    const answered = await api.POST({ json: async () => ({ requestId: 'question', answers: { a: 'yes' } }) }, params);
    assert.equal(answered.status, 200);
    assert.deepEqual(dispatches.map((action) => action.payload.operation), ['interaction-state', 'answer-interaction']);
    assert.equal(checks(), 0);
  }
});

test('Antigravity web answers expire the matching pending Lark card only after acceptance', async () => {
  const submit = { json: async () => ({ requestId: 'question', answers: {} }) };
  for (const accepted of [true, false]) {
    const { api, dispatches, expiredCards } = fixture('antigravity', { accepted });
    const result = await api.POST(submit, params);
    assert.equal(result.body.ok, accepted);
    assert.deepEqual(dispatches, [{ type: 'task-chat-send-antigravity', payload: {
      operation: 'answer-interaction', taskId: 'task', chatId: 'chat', sessionId: 'session', requestId: 'question', answers: {},
    } }]);
    assert.deepEqual(expiredCards, accepted ? [{ chatId: 'chat', requestId: 'question', provider: 'antigravity' }] : []);
  }
});
test('restoring collaborator interactions does not grant delivery queries or observer operations', async () => {
  const scoped = fixture();
  assert.equal((await scoped.api.GET({ url: 'http://localhost/interaction?messageId=receipt' }, params)).body.ok, false);
  assert.equal(scoped.checks(), 1); assert.equal(scoped.dispatches.length, 0);
  const observer = fixture('claude-code', { operator: false });
  assert.equal((await observer.api.POST({ json: async () => ({ requestId: 'question', answers: { a: 'yes' } }) }, params)).body.ok, false);
  assert.equal(observer.dispatches.length, 0);
});
