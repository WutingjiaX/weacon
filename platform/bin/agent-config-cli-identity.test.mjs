import assert from 'node:assert/strict';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

class ConfigError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
function setup(overrides = {}) {
  const reads = [];
  const chat = { owner_sso_id: 'owner', provider: 'codex', task_owner: 'owner', bound_agent_id: 'devbox', task_status: 'ready', ...overrides.chat };
  const load = groupInitializationLoader({
    'module/agents/registry': { getAgent: async () => ({ device_type: 'local', owner_sso_id: 'owner' }) },
    'module/auth/users': { getUserBySsoId: async () => ({ username: 'user', email: 'owner@example.com' }) },
    'module/devbox/keys': { authenticateBoundAgent: async (token) => ({ ok: token === 'credential', ownerSsoId: overrides.boundOwner ?? 'owner' }) },
    'module/agent-configs/files': { UserAgentConfigError: ConfigError },
    'module/rds': { queryOneWeaconRow: async (sql, values) => {
      reads.push({ sql, values });
      if (sql.includes('JOIN weacon_tasks')) return overrides.missing ? null : chat;
      if (sql.includes('weacon_bot_chat_origins')) return overrides.bot ? { chat_id: 'chat' } : null;
      if (sql.includes('weacon_user_bot_conversations')) return overrides.legacyBot ? { chat_id: 'chat' } : null;
      if (sql.includes('weacon_chat_collaborations')) return overrides.collaboration ? { chat_id: 'chat' } : null;
      if (sql.includes('weacon_chat_message_attributions')) return overrides.foreignActor ? { id: 1 } : null;
      throw new Error(`unexpected query: ${sql}`);
    } },
  });
  return { ...load('module/agent-configs/cli-identity.ts'), reads };
}
const task = { agentId: 'devbox', sourceContext: { kind: 'task', taskId: 'task', chatId: 'chat', provider: 'codex' } };

test('CLI identity authenticates local owner without trusting caller supplied actor', async () => {
  const api = setup();
  const result = await api.agentConfigCliIdentity('credential', { agentId: 'devbox', sourceContext: { kind: 'local' } });
  assert.equal(result.actor.ssoId, 'owner');
  assert.equal(api.reads.length, 0);
  await assert.rejects(api.agentConfigCliIdentity('credential', { agentId: 'devbox', sourceContext: { kind: 'local', ssoId: 'admin' } }), { status: 403 });
  await assert.rejects(api.agentConfigCliIdentity('wrong', task), { status: 401 });
  await assert.rejects(setup({ boundOwner: 'someone' }).agentConfigCliIdentity('credential', task), { status: 401 });
});
test('private owner Task is tied to the real Chat, Provider and DevBox', async () => {
  const api = setup();
  assert.equal((await api.agentConfigCliIdentity('credential', task)).chatId, 'chat');
  assert.deepEqual(api.reads[0].values, ['chat', 'task']);
  for (const chat of [{ owner_sso_id: 'other' }, { task_owner: 'other' }, { bound_agent_id: 'other' },
    { provider: 'claude-code' }, { task_status: 'deleting' }, { archived_at: 'today' }, { allow_shared_continue: 1 }]) {
    await assert.rejects(setup({ chat }).agentConfigCliIdentity('credential', task), { status: 403, code: 'ACTOR_CONTEXT_REQUIRED' });
  }
});
test('Bot and collaboration sources fail closed instead of acquiring the owner management identity', async () => {
  for (const overrides of [{ bot: true }, { legacyBot: true }, { collaboration: true }, { foreignActor: true }, { missing: true }]) {
    await assert.rejects(setup(overrides).agentConfigCliIdentity('credential', task), { code: 'ACTOR_CONTEXT_REQUIRED' });
  }
  for (const sourceContext of [undefined, [], {}, { kind: 'task', taskId: 'task', provider: 'codex' }, { ...task.sourceContext, actor: 'admin' }]) {
    await assert.rejects(setup().agentConfigCliIdentity('credential', { agentId: 'devbox', sourceContext }), { status: 403 });
  }
});
