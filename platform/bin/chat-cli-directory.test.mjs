import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, imports) {
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, (name) => imports[name] ?? {});
  return exports;
}

test('Weacon CLI directory scopes the hierarchy and Agent references to the authenticated binding', async () => {
  class TaskChatCreationError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }
  const actor = 'bound-user';
  const listing = [];
  const devices = [{ devboxId: 'shared-box', name: '共享开发机', status: 'online' }];
  const saved = { configId: 7, id: 7, name: '评审', scope: 'team', teamId: 2, agentsMd: 'private content' };
  const directory = load('module/tasks/chat-cli-directory.ts', {
    './create-task-chat': { TaskChatCreationError },
    './chat-creation-targets': {
      CHAT_CREATION_TARGET_ID: /^[A-Za-z0-9_-]{1,64}$/,
      listChatCreationDevboxes: async ({ ssoId }, devboxId) => {
        assert.equal(ssoId, actor);
        if (devboxId && devboxId !== 'shared-box') throw new TaskChatCreationError('denied', 404);
        return devices;
      },
      listChatCreationTasks: async ({ ssoId }, ids) => {
        assert.equal(ssoId, actor);
        assert.deepEqual(ids, ['shared-box']);
        return [{ taskId: 'task-a', devboxId: 'shared-box', name: '任务 A' }];
      },
    },
    '../rds': {
      queryWeaconRows: async (sql, parameters) => {
        listing.push({ sql, parameters });
        assert.match(sql, /chat.owner_sso_id = \?/);
        assert.match(sql, /task.agent_id IN \(\?\)/);
        assert.deepEqual(parameters.slice(0, 2), ['shared-box', actor]);
        if (parameters.includes('denied-chat') || parameters.includes('another-task')) return [];
        return [{ id: 5, chat_id: 'chat-5', title: '已授权', provider: 'codex', chat_kind: 'task-chat',
          task_id: 'task-a', task_name: '任务 A', agent_id: 'shared-box' }];
      },
    },
    '../rds/schema': { localChatsSchemaAvailable: async () => false, localFolderArchiveBridgeAvailable: async () => false },
    '../local-chats/discovery-policy.mjs': { buildLocalChatDiscovery: () => ({ sql: "task.workspace_kind <> 'local'", params: [] }) },
    '../teams/service': { listMyTeams: async (ids) => {
      assert.deepEqual(ids, ['bound@example.com', actor]);
      return [{ id: 2, name: '组 A' }, { id: 4, name: '归档组', archived_at: 'archived' }];
    } },
    '../agent-configs/access': { requireTeamAgentAccess: async (identity, teamId) => {
      assert.equal(identity.ssoId, actor); assert.equal(teamId, 2); return 'member';
    } },
    '../agent-configs/store': {
      listConfigSummaries: async (identity, owner) => {
        assert.equal(identity.ssoId, actor);
        if (owner.type === 'personal') return [];
        assert.equal(owner.teamId, 2);
        return [saved];
      },
      readConfigReference: async (identity, owner, id) => {
        assert.equal(identity.ssoId, actor);
        if (owner.teamId !== 2 || id !== 7) throw new TaskChatCreationError('denied', 404);
        return saved;
      },
    },
  });
  const route = load('app/api/agents/chats/operations/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => Response.json(body, options) } },
    '@/module/tasks/chat-cli-directory': directory,
    '@/module/tasks/create-task-chat': { TaskChatCreationError },
    '@/module/agent-configs/files': { UserAgentConfigError: class extends Error {} },
    '@/module/tasks/chat-cli-operations': { ChatCliOperationError: class extends Error {} },
    '@/module/tasks/chat-operation-requests': { ChatOperationRequestConflict: class extends Error {} },
    '@/module/tasks/chat-session-target': { ChatSessionTargetError: class extends Error {} },
    '@/module/agents/access': { DevboxAccessError: class extends Error {}, DevboxSharingError: class extends Error {} },
    '@/module/tasks/chat-cli-creation': { isChatCreationRequest: () => false },
    '@/module/agents/registry': { getAgent: async (id) => ({ agent_id: id, owner_sso_id: actor, device_type: 'local' }) },
    '@/module/auth/users': { getUserBySsoId: async () => ({ email: 'bound@example.com' }) },
    '@/module/devbox/keys': {
      authenticateBoundAgent: async (token, id) => token === 'bound' && id === 'source-box' ? { ok: true, ownerSsoId: actor } : { ok: false },
    },
  });
  const request = (selector, token = 'bound', extra = {}) => route.POST(new Request('http://weacon.local', {
    method: 'POST', headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify({ operation: 'directory', agentId: 'source-box', selector, ...extra }),
  }));
  assert.equal((await request({ kind: 'devboxes' }, 'wrong')).status, 401);
  assert.equal((await request({ kind: 'devboxes' }, 'bound', { actor: 'other' })).status, 400);
  assert.deepEqual((await (await request({ kind: 'devboxes' })).json()).items, devices);
  assert.equal(listing.length, 0);
  assert.equal((await request({ kind: 'tasks', devboxId: 'other-box' })).status, 404);
  assert.equal((await (await request({ kind: 'tasks', devboxId: 'shared-box' })).json()).items[0].taskId, 'task-a');
  const selected = { kind: 'chats', devboxId: 'shared-box', taskId: 'task-a', chatId: 'chat-5' };
  assert.equal((await (await request(selected)).json()).items[0].chatId, 'chat-5');
  assert.deepEqual(listing.at(-1).parameters, ['shared-box', actor, 'task-a', 'chat-5']);
  assert.deepEqual((await (await request({ ...selected, taskId: 'another-task' })).json()).items, []);
  assert.deepEqual((await (await request({ ...selected, chatId: 'denied-chat' })).json()).items, []);
  assert.equal((await request({ kind: 'chats', chatId: 'chat-5' })).status, 400);
  await request({ kind: 'chats', search: '支付%_!' });
  assert.ok(listing.at(-1).parameters.includes('%支付!%!_!!%'));
  assert.deepEqual((await (await request({ kind: 'agents' })).json()).items,
    [{ configId: 7, teamId: 2, scope: 'team', name: '评审', teamName: '组 A', canDispatch: true }]);
  assert.equal((await (await request({ kind: 'agents', configId: 7, teamId: 2 })).json()).items[0].canDispatch, true);
  assert.equal((await request({ kind: 'agents', configId: 7, teamId: 4 })).status, 404);
});
