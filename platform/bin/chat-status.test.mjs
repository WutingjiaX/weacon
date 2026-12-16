import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => modules[name] ?? {});
  return exports;
}
const values = load('module/tasks/chat-status.ts');

test('Platform and independently packaged Agent agree on the status protocol', () => {
  const agent = load('../weacon-agent/src/chat-status.ts');
  assert.deepEqual(agent.CHAT_STATUSES, values.CHAT_STATUSES);
});

test('real creation SQL defaults all new Chat entry points without backfilling historical rows', async () => {
  const writes = [];
  const execute = async (sql, args) => { writes.push([sql, args]); return { affectedRows: 1 }; };
  const rds = { executeWeacon: execute, withWeaconTransaction: async (fn) => fn({ execute }) };
  const registry = load('module/tasks/registry.ts', {
    '../rds': rds,
    './chat-fork-store': load('module/tasks/chat-fork-store.ts', { '../rds': rds, './chat-fork': load('module/tasks/chat-fork.ts') }),
    './session-state-store.mjs': { createSessionStateStore: () => ({}) },
  });
  for (const [chatId, chatKind, parentChatId] of [['regular', 'task-chat'], ['feature', 'feature-chat'], ['child', 'task-chat', 'regular']]) {
    await registry.createChat({ chatId, chatKind, parentChatId, taskId: 'task', ownerSsoId: 'owner', provider: 'codex' });
  }
  await registry.createForkedChat({ chatId: 'fork', sessionId: 'session', source: {
    task_id: 'task', owner_sso_id: 'owner', provider: 'codex', status: 'done',
  } });
  const bot = load('module/user-bot-gateway/store.ts', { '../rds': rds,
    '../rds/schema': { botContextSchemaAvailable: async () => false },
    '../bot-context/origins': load('module/bot-context/origins.ts', {
      '../rds/schema': { botContextSchemaAvailable: async () => false },
    }),
  });
  await bot.createAndBindBotChat({ chatId: 'bot', taskId: 'task', ownerSsoId: 'owner', provider: 'pi', conversationId: 'conversation', title: 'bot', incrementGeneration: false });
  const migration = fs.readFileSync(new URL('../module/rds/migrations/058_chat_status.sql', import.meta.url), 'utf8');
  const result = execFileSync('python3', ['-c', `
import json, sqlite3, sys
p=json.load(sys.stdin)
c=sqlite3.connect(':memory:')
c.execute('CREATE TABLE weacon_task_chats (chat_id TEXT PRIMARY KEY, task_id TEXT, owner_sso_id TEXT, provider TEXT, chat_kind TEXT, title TEXT, title_source TEXT, parent_chat_id TEXT, settings_json TEXT, session_id TEXT, last_user_message_at TEXT)')
c.execute("INSERT INTO weacon_task_chats(chat_id) VALUES('legacy')")
c.executescript(p['migration'])
for sql,args in p['writes']:
 if 'INSERT INTO weacon_task_chats' in sql:c.execute(sql,args)
print(json.dumps(dict(c.execute('SELECT chat_id,status FROM weacon_task_chats'))))
`], { input: JSON.stringify({ writes, migration }), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), { legacy: null, regular: 'in_progress', feature: 'in_progress', child: 'in_progress', fork: 'in_progress', bot: 'in_progress' });
});

test('status service supports explicit changes, retries, legacy null and observer rejection', async () => {
  let status = null;
  let allowed = true;
  const writes = [];
  const service = load('module/tasks/chat-status-service.ts', {
    './chat-status': values,
    '../rds/schema': { ensureChatStatusSchema: async () => {} },
    './registry': { getChatForOperator: async () => allowed ? { owner_sso_id: 'owner' } : null },
    '../rds': { withWeaconTransaction: async (fn) => fn({
      queryOne: async () => allowed ? { chat_id: 'chat' } : null,
      execute: async (sql, args) => { writes.push(sql); status = args[0]; },
    }) },
  });
  for (const next of [...values.CHAT_STATUSES, 'done', 'done', 'in_progress']) {
    assert.deepEqual(await service.updateChatStatusForOperator('owner', 'chat', next), { chatId: 'chat', status: next });
    assert.equal(status, next);
  }
  assert(writes.every((sql) => !/running|session_id|last_user_message/.test(sql)));
  await assert.rejects(service.updateChatStatusForOperator('owner', 'chat', null), { status: 400 });
  allowed = false;
  await assert.rejects(service.updateChatStatusForOperator('observer', 'chat', 'done'), { status: 404 });
});

test('machine update checks the entire Task/provider/DevBox binding inside the transaction', async () => {
  let exists = true;
  const writes = [];
  const service = load('module/tasks/chat-status-service.ts', {
    './chat-status': values,
    '../rds/schema': { ensureChatStatusSchema: async () => {} },
    '../rds': { withWeaconTransaction: async (fn) => fn({
      queryOne: async (sql, args) => {
        assert.match(sql, /FOR UPDATE/);
        assert.match(sql, /a.owner_sso_id = \?/);
        assert.deepEqual(args, ['chat', 'task', 'codex', 'agent', 'owner']);
        return exists ? { chat_id: 'chat' } : null;
      },
      execute: async (sql, args) => { writes.push({ sql, args }); },
    }) },
  });
  const input = { chatId: 'chat', taskId: 'task', provider: 'codex', agentId: 'agent', ownerSsoId: 'owner', status: 'done' };
  assert.deepEqual(await service.updateChatStatusForAgent(input), { chatId: 'chat', status: 'done' });
  assert.deepEqual(writes[0].args, ['done', 'chat']);
  exists = false;
  await assert.rejects(service.updateChatStatusForAgent(input), { status: 403 });
  assert.equal(writes.length, 1);
});

test('machine route requires a valid bound Agent and rejects malformed bodies', async () => {
  let authenticated = false;
  const writes = [];
  const service = load('module/tasks/chat-status-service.ts');
  const route = load('app/api/agents/chats/[chatId]/status/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ ...body, httpStatus: init?.status ?? 200 }) } },
    '@/module/agents/registry': { getAgent: async () => ({ owner_sso_id: 'owner' }) },
    '@/module/devbox/keys': { authenticateBoundAgent: async () => ({ ok: authenticated, ownerSsoId: 'owner' }) },
    '@/module/tasks/providers': { isChatProvider: (value) => ['claude-code', 'codex', 'traex', 'pi'].includes(value) },
    '@/module/tasks/chat-status': values,
    '@/module/tasks/chat-status-service': { ...service, updateChatStatusForAgent: async (input) => { writes.push(input); return { chatId: input.chatId, status: input.status }; } },
  });
  const body = { agentId: 'agent', taskId: 'task', provider: 'codex', status: 'done', ownerSsoId: 'forged' };
  const request = (value = body, bearer = 'key') => route.PATCH(new Request('http://test/status', {
    method: 'PATCH', headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, body: JSON.stringify(value),
  }), { params: { chatId: 'chat' } });
  assert.equal((await request(body, '')).httpStatus, 401);
  assert.equal((await request()).httpStatus, 401);
  for (const invalid of [null, [], 'text', {}, { ...body, status: 'running' }]) assert.equal((await request(invalid)).httpStatus, 400);
  assert.equal(writes.length, 0);
  authenticated = true;
  assert.equal((await request()).ok, true);
  assert.equal(writes[0].ownerSsoId, 'owner');
});

test('board groups all Chat kinds by business status and keeps historical null separate', () => {
  const board = load('app/lib/requirementBoard.ts', { './chatBoard': load('app/lib/chatBoard.ts', { '@/module/tasks/chat-status': values }) });
  const chat = (id, status, kind = 'task-chat') => ({ chat_id: id, task_id: 'task', created_at: '2026-10-16', status, chat_kind: kind, running: true });
  const task = { task_id: 'task', requirement_id: 1, chats: [chat('old', null), chat('main', 'done', 'feature-chat'), chat('sub', 'blocked')] };
  const items = board.requirementBoardItems([task, task, { ...task, requirement_id: 2 }], 1);
  assert.equal(items.length, 3);
  const groups = board.groupRequirementChats(items);
  assert.equal(groups.get('unset')[0].chat.chat_id, 'old');
  assert.equal(groups.get('done')[0].chat.chat_id, 'main');
  assert.equal(groups.get('blocked')[0].chat.chat_id, 'sub');
  assert.equal(groups.get('in_progress').length, 0, 'running must not override business status');
});

test('exact migration gate rejects missing/incorrect schema and retries after migration', async () => {
  const sql = fs.readFileSync(new URL('../module/rds/migrations/058_chat_status.sql', import.meta.url), 'utf8');
  assert.match(sql, /ADD COLUMN `status` varchar\(32\) DEFAULT NULL/);
  assert.doesNotMatch(sql, /\bUPDATE\b|\bINSERT\b|\bDELETE\b/i);
  const checksum = crypto.createHash('sha256').update(sql).digest('hex');
  let row = null;
  const gate = load('module/rds/schema.ts', { './index': { queryOneWeaconRow: async (_sql, args) => {
    assert.deepEqual(args, ['058']); return row;
  } } });
  await assert.rejects(gate.ensureChatStatusSchema(), /058/);
  row = { version: '058', checksum: 'wrong' };
  await assert.rejects(gate.ensureChatStatusSchema(), /058/);
  row = { version: '058', checksum };
  await gate.ensureChatStatusSchema();
});
