import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as policy from '../module/local-chats/policy.mjs';

function load(file, modules) {
  const exports = {};
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return exports;
}

function fixture(provider, viewerAccess = 'owner') {
  const sideEffects = [];
  const identity = { ssoId: 'owner' };
  const chat = { chat_id: 'local-chat', task_id: 'local-task', owner_sso_id: 'owner', provider,
    chat_kind: 'local-chat', allow_shared_continue: true, viewer_access: viewerAccess };
  const task = { task_id: 'local-task', agent_id: 'agent', workspace_kind: 'local' };
  const forbidden = (name) => () => { sideEffects.push(name); throw new Error(`side effect before guard: ${name}`); };
  const json = { NextResponse: { json: (body, init) => Response.json(body, init) } };
  const access = load('module/local-chats/access.ts', { 'server-only': {}, 'next/server': json,
    '../rds': { queryOneWeaconRow: forbidden('database') }, './policy.mjs': policy });
  const modules = {
    'node:crypto': crypto, 'next/server': json,
    '@/module/local-chats/access': access,
    '@/module/tasks/chat-request-identity': { chatRequestIdentity: () => identity, chatRequestOrchestrator: async () => undefined },
    '@/module/tasks/registry': { getChatForOperator: async () => chat, getTaskForChatOwner: forbidden('task lookup'),
      updateChatSettings: forbidden('settings'), reserveChatSession: forbidden('session reserve'),
      beginChatTitleGeneration: forbidden('title'), touchChatUserMessage: forbidden('touch message') },
    '@/module/agents/registry': { dispatchAction: forbidden('provider dispatch') },
    '@/module/tasks/chat-message-queue': { enqueueChatMessage: forbidden('queue insert'), drainChatMessageQueue: forbidden('queue dispatch'),
      cancelChatMessage: forbidden('queue cancel'), retryChatMessage: forbidden('queue retry'), steerQueuedChatMessage: forbidden('queue steer') },
    '@/module/tasks/claude': { getInteractiveChatContext: async () => ({ chat, task }) },
    '@/module/tasks/app-server': { getInteractiveAppServerContext: async () => ({ chat, task }) },
    '@/module/tasks/chat-steering': { steerChatMessage: forbidden('steer') },
    '@/module/tasks/chat-message-attributions': { recordMessageAttribution: forbidden('attribution') },
    '@/module/tasks/subagent-injection-control': { captureSubagentInjectionPause: forbidden('runtime pause'), dispatchUserTurn: forbidden('dispatch lock') },
  };
  return { sideEffects, access, send: load('app/api/tasks/chat/send/route.ts', modules),
    queue: load('app/api/tasks/chat/[chatId]/queue/route.ts', modules), command: load('app/api/tasks/chat/[chatId]/command/route.ts', modules) };
}

const request = (method, body) => new Request('http://platform/chat', { method,
  ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });
const params = { params: { chatId: 'local-chat' } };
async function rejected(response) {
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'LOCAL_CHAT_READ_ONLY');
}

test('send, steer, enqueue, retry, cancel and commands reject a local target before side effects', async () => {
  for (const provider of ['claude-code', 'codex', 'traex']) for (const role of ['owner', 'shared']) {
    const f = fixture(provider, role);
    await rejected(await f.send.POST(request('POST', { chatId: 'local-chat', text: '不能远程执行' })));
    await rejected(await f.send.POST(request('POST', { chatId: 'local-chat', text: '插入消息', steer: true })));
    await rejected(await f.queue.POST(request('POST', { text: '排队消息' }), params));
    await rejected(await f.queue.PATCH(request('PATCH', { id: 'queued', operation: 'retry' }), params));
    await rejected(await f.queue.PATCH(request('PATCH', { id: 'queued', operation: 'steer' }), params));
    await rejected(await f.queue.DELETE(request('DELETE'), params));
    for (const command of ['stop', 'compact', 'model', 'plan', 'permission-mode', 'goal', 'review']) {
      await rejected(await f.command.POST(request('POST', { command }), params));
    }
    assert.deepEqual(f.sideEffects, [], `${provider}/${role}`);
  }
});


test('local Task script operations reject before dispatch and action-outcome notifications', async () => {
  const f = fixture('codex');
  const task = { task_id: 'local-task', workspace_kind: 'local', agent_id: 'agent' };
  const forbidden = () => { f.sideEffects.push('script side effect'); throw new Error('unexpected script side effect'); };
  const scripts = load('module/tasks/scripts.ts', { 'server-only': {},
    '../agents/registry': { dispatchAction: forbidden, recordActionOutcome: forbidden },
    './registry': { getTask: async () => task, getTaskForViewer: async () => task },
    '../local-chats/access': f.access,
  });
  for (const operation of ['list', 'logs', 'start', 'stop', 'restart']) {
    await assert.rejects(scripts.dispatchTaskScript('owner', task.task_id, operation), { code: 'LOCAL_CHAT_READ_ONLY' });
  }
  assert.deepEqual(f.sideEffects, []);
});
