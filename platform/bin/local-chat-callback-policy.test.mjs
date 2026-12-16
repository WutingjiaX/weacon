import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { loadCallbackPolicy } from './local-callback-test-modules.mjs';

test('callback classifier resolves either identity, caches existing immutable kinds and retries absent/error rows', async () => {
  const rows = new Map([['local', { chat_kind: 'local-chat', workspace_kind: 'local' }], ['managed', { chat_kind: 'task-chat', workspace_kind: 'task' }]]);
  const calls = [];
  let fail = true;
  const policy = loadCallbackPolicy(async (_sql, [id]) => {
    calls.push(id);
    if (id === 'error' && fail) { fail = false; throw new Error('temporary read failure'); }
    return rows.get(id) ?? null;
  });
  assert.equal(await policy.isLocalManagedCallback('task-chat-send-codex', { chatId: 'local' }), true);
  assert.equal(await policy.isLocalManagedCallback('task-add-repo', { taskId: 'local' }), true);
  assert.equal(await policy.isLocalManagedCallback('task-chat-send', { chatId: 'managed', taskId: 'local' }), true);
  const count = calls.length;
  assert.equal(await policy.isLocalManagedCallback('task-chat-send-codex', { chatId: 'local' }), true);
  assert.equal(calls.length, count);
  assert.equal(await policy.isLocalManagedCallback('task-chat-send', { chatId: 'new-session' }), false);
  rows.set('new-session', rows.get('local'));
  assert.equal(await policy.isLocalManagedCallback('task-chat-send', { chatId: 'new-session' }), true);
  await assert.rejects(policy.isLocalManagedCallback('task-chat-send', { chatId: 'error' }));
  rows.set('error', rows.get('local'));
  assert.equal(await policy.isLocalManagedCallback('task-chat-send', { chatId: 'error' }), true);
  assert.equal(await policy.isLocalManagedCallback('agent-notify', { chatId: 'local' }), false);
});

test('the actual callback route rejects forged local progress and task callbacks before all side effects', async () => {
  const effects = [];
  const guard = loadCallbackPolicy(async () => ({ chat_kind: 'local-chat', workspace_kind: 'local' }));
  const modules = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/module/local-chats/callback-policy': guard,
  };
  const forbidden = new Proxy({}, { get: (_value, name) => () => { effects.push(name); throw new Error(`unexpected side effect ${String(name)}`); } });
  const route = {};
  const code = ts.transpileModule(readFileSync(new URL('../app/api/callback/route.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  new Function('exports', 'require', code)(route, (name) => modules[name] ?? forbidden);
  for (const [actionType, payload] of [
    ['task-chat-send-codex', { chatId: 'local', sessionId: 'forged-native', event: { type: 'thread.started', thread_id: 'forged' } }],
    ['task-chat-send', { chatId: 'local', sessionId: 'native', sessionExists: false }],
    ['task-add-repo', { taskId: 'local', repo: { name: 'forged-repo', branch: 'main' } }],
    ['task-create', { taskId: 'local' }], ['task-delete', { taskId: 'local' }],
    ['task-automation-retry', { taskId: 'local' }], ['chat-session-transfer', { chatId: 'local' }],
  ]) {
    const response = await route.POST(new Request('http://platform/api/callback', { method: 'POST', headers: { authorization: 'Bearer test-gateway' }, body: JSON.stringify({ agentId: 'agent',
      actionType, payload, type: 'progress', version: '9.0.0',
    }) }));
    assert.equal(response.status, 409, actionType);
    assert.equal((await response.json()).code, 'LOCAL_CHAT_READ_ONLY');
  }
  assert.deepEqual(effects, []);
});
