import assert from 'node:assert/strict';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

class ConfigError extends Error { constructor(message, status = 400, code = 'INVALID_AGENT_CONFIG') { super(message); Object.assign(this, { status, code }); } }
const actor = { ssoId: 'admin', email: 'admin@example.com', username: 'Admin' };
const config = { id: 42, globalId: 142, scope: 'team', teamId: 12, version: 'team:1', updatedAt: '2026-11-27T00:00:00.000Z', agentsMd: 'prompt', skills: [], name: 'Agent',
  capabilities: { canEdit: true, canBind: true, canDelete: true, canShare: false } };
function fixture(options = {}) {
  let state = { bot: { id: 7, scope: 'team', team_id: 12, config_version: 3, agent_config_id: 142, worktree_team_agent_config_id: 42, ...options.bot }, changes: [] };
  const calls = [];
  const tx = {
    queryOne: async (sql, [botId, teamId]) => {
      assert.match(sql, /FROM weacon_user_bots WHERE id = \? AND scope = 'team' AND team_id = \? FOR UPDATE/);
      const { bot } = state;
      return bot.scope === 'team' && bot.id === botId && bot.team_id === teamId ? structuredClone(bot) : null;
    },
    execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('UPDATE weacon_user_bots')) Object.assign(state.bot, { agent_config_id: params[0], worktree_agent_config_id: params[1], worktree_team_agent_config_id: params[2], config_version: state.bot.config_version + 1 });
      else if (sql.includes('INSERT INTO weacon_agent_config_changes')) state.changes.push(params);
      else throw new Error(`unexpected SQL ${sql}`);
      return { affectedRows: 1 };
    },
  };
  const load = groupInitializationLoader({
    'module/rds': { withWeaconTransaction: async (fn) => {
      const before = structuredClone(state);
      try { return await fn(tx); } catch (error) { state = before; throw error; }
    } },
    'module/user-bots/config-access': {
      getEditableBotRow: async () => structuredClone(state.bot),
      parseExpectedConfigVersion: (value) => value,
      lockEditableBot: async (_tx, _actor, _bot, expected) => {
        if (expected !== state.bot.config_version) throw new ConfigError('stale bot', 409);
        return state.bot;
      },
    },
    'module/user-agent-configs/registry': { UserAgentConfigError: ConfigError },
    'module/agent-configs/store': { readConfig: async () => {
      if (options.readOnly) throw new ConfigError('read only', 403);
      return { ...config, version: `team:${options.revision ?? 1}`, agentsMd: options.prompt ?? 'prompt',
        capabilities: options.capabilities ?? config.capabilities };
    } },
    'module/agent-configs/storage': { ensureUnifiedAgentStorage: async () => {} },
  });
  return { ...load('module/agent-configs/bindings.ts'), get state() { return state; }, calls };
}
const input = { operation: 'bind', botId: 7, expectedConfigVersion: 3, expectedVersion: 'team:1' };

test('CLI binding atomically replaces the reference, increments Bot version, and audits without file bodies', async () => {
  const f = fixture();
  const result = await f.bindAgentConfig(actor, config, input, 'source-chat');
  assert.equal(result.configVersion, 4);
  assert.equal(result.effective, 'new-chat');
  assert.equal(f.state.bot.worktree_team_agent_config_id, 42);
  assert.equal(f.state.bot.worktree_agent_config_id, null);
  assert.doesNotMatch(f.calls[0].sql, /system_prompt/);
  assert.equal(f.state.changes.length, 1);
  assert.equal(f.state.changes[0].at(-1), 'source-chat');
  assert.equal(JSON.stringify(f.state.changes).includes('prompt'), false);
});
test('CLI binding checks the config and Bot versions independently, and rejects another team or read-only actor', async () => {
  for (const [options, expected] of [[{ revision: 2 }, 'CONFIG_CHANGED'], [{ bot: { config_version: 4 } }, undefined],
    [{ bot: { team_id: 99 } }, 'BINDING_SCOPE_MISMATCH'], [{ bot: { scope: 'user' } }, 'BINDING_SCOPE_MISMATCH'], [{ readOnly: true }, undefined],
    [{ capabilities: { canEdit: true, canBind: false } }, 'TEAM_AGENT_READ_ONLY']]) {
    const f = fixture(options);
    await assert.rejects(f.bindAgentConfig(actor, config, input), (error) => expected ? error.code === expected : error.status >= 400);
    assert.equal(f.calls.length, 0);
  }
});
test('an overlong configuration cannot be bound but can still be unbound with exact versions', async () => {
  const f = fixture({ prompt: 'x'.repeat(16001) });
  await assert.rejects(f.bindAgentConfig(actor, config, input), /16000/);
  assert.equal(f.calls.length, 0);
  const result = await f.bindAgentConfig(actor, config, { ...input, operation: 'unbind' });
  assert.equal(result.configVersion, 4);
  assert.equal(f.state.bot.worktree_team_agent_config_id, null);
});
test('unbind cannot silently remove a different configuration', async () => {
  const f = fixture({ bot: { agent_config_id: 199, worktree_team_agent_config_id: 99 } });
  await assert.rejects(f.bindAgentConfig(actor, config, { ...input, operation: 'unbind' }), { code: 'BINDING_CHANGED' });
  assert.equal(f.calls.length, 0);
});
