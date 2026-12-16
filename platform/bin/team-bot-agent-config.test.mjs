import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

class BotConfigError extends Error { constructor(status, message) { super(message); this.status = status; } }
class UserAgentConfigError extends Error { constructor(code) { super(code); this.code = code; } }

function bindings(overrides = {}) {
  const source = readFileSync(new URL('../module/user-bots/agent-config-bindings.ts', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/export /g, '');
  const dependencies = {
    BotConfigError, UserAgentConfigError,
    getTeamAgentConfig: async () => ({ agentsMd: '', skills: [] }),
    getUserBySsoId: async () => ({ email: 'owner@example.com', username: 'owner' }),
    requireTeamAgentAccess: async () => 'member',
    legacyConfigRow: async () => null, globalConfigRow: async () => null,
    ensureTeamAgentConfigSchema: async () => {}, ensureUnifiedAgentStorage: async () => {},
    resolveVisibleUserAgentConfig: async () => ({ agentsMd: '', skills: [] }),
    resolveTeamAgentConfig: async () => ({ agentsMd: '', skills: [] }),
    readConfig: async () => ({ agentsMd: 'safe prompt' }),
    lockTeamAgentConfig: async () => {}, lockVisibleUserAgentConfig: async () => {}, ...overrides,
  };
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(dependencies), `${code}\nreturn { botAgentBinding, validateBotAgentBinding, lockBotAgentBinding, resolveBotAgentConfig };`)(...Object.values(dependencies));
}

const teamBot = { scope: 'team', team_id: 5, owner_sso_id: 'old-owner', worktree_agent_config_id: null, worktree_team_agent_config_id: 8 };
const personalBot = { ...teamBot, scope: 'user', team_id: null, owner_sso_id: 'owner-legacy-id' };
const teamBinding = { userAgentConfigId: null, teamAgentConfigId: 8 };

test('binding compatibility preserves existing team selection and explicit null unbinds it', () => {
  const { botAgentBinding } = bindings();
  assert.deepEqual(botAgentBinding(teamBot, { userAgentConfigId: null }), { userAgentConfigId: null, teamAgentConfigId: 8 });
  assert.deepEqual(botAgentBinding(teamBot, { userAgentConfigId: null, teamAgentConfigId: null }), { userAgentConfigId: null, teamAgentConfigId: null });
  assert.throws(() => botAgentBinding(teamBot, { userAgentConfigId: 4, teamAgentConfigId: 8 }), /不能同时绑定/);
  assert.deepEqual(botAgentBinding(personalBot, teamBinding), teamBinding);
  assert.deepEqual(botAgentBinding(personalBot, { userAgentConfigId: 4 }), { userAgentConfigId: 4, teamAgentConfigId: null });
  assert.throws(() => botAgentBinding(teamBot, { userAgentConfigId: 4 }), /快照导入团队/);
  const legacy = { ...teamBot, worktree_agent_config_id: 4, worktree_team_agent_config_id: null };
  assert.deepEqual(botAgentBinding(legacy, { userAgentConfigId: 4 }), { userAgentConfigId: 4, teamAgentConfigId: null });
});

test('runtime team binding uses team ownership without looking up the creator', async () => {
  const calls = [];
  const { resolveBotAgentConfig } = bindings({
    resolveTeamAgentConfig: async (...args) => { calls.push(args); return { agentsMd: 'team prompt', skills: [] }; },
    resolveVisibleUserAgentConfig: async () => { throw new Error('must not use creator identity'); },
  });
  const config = { scope: 'team', teamId: 5, ownerSsoId: 'departed-owner', worktreeAgentConfigId: null, worktreeTeamAgentConfigId: 8 };
  assert.equal((await resolveBotAgentConfig(config)).agentsMd, 'team prompt');
  assert.deepEqual(calls, [[5, 8]]);
  assert.equal(await resolveBotAgentConfig({ ...config, scope: 'user' }), null);
  assert.equal(await resolveBotAgentConfig({ ...config, worktreeAgentConfigId: 3 }), null);
  assert.equal(await resolveBotAgentConfig({ ...config, teamId: 7, agentConfigId: 108 }), null);
});

test('team binding validates against Bot team, enforces prompt limit and locks the same target', async () => {
  const calls = [];
  const actor = { ssoId: 'admin' };
  const api = bindings({
    getTeamAgentConfig: async (...args) => { calls.push(args); return { agentsMd: 'x'.repeat(16001), skills: [] }; },
    lockTeamAgentConfig: async (...args) => { calls.push(args); },
  });
  await assert.rejects(api.validateBotAgentBinding(actor, teamBot, { userAgentConfigId: null, teamAgentConfigId: 8 }), /16000/);
  const transaction = { queryOne: async () => ({ agents_md: 'safe prompt' }) };
  await api.lockBotAgentBinding(transaction, actor, teamBot, teamBinding, 5);
  assert.deepEqual(calls, [[actor, 5, 8], [transaction, actor, 5, 8]]);
});

test('personal Bot binding resolves the actual Team and rechecks Owner access under the write lock', async () => {
  const calls = [];
  let role = 'member';
  const api = bindings({
    legacyConfigRow: async (scope, id) => {
      assert.deepEqual([scope, id], ['team', 8]);
      return { team_id: 5 };
    },
    requireTeamAgentAccess: async (actor, teamId, write, tx) => {
      calls.push({ actor, teamId, write, tx });
      return role;
    },
  });
  const actor = { ssoId: 'owner-legacy-id', email: '', username: '' };
  const teamId = await api.validateBotAgentBinding(actor, personalBot, teamBinding);
  assert.equal(teamId, 5);
  const transaction = { queryOne: async () => ({ email: 'owner@example.com', username: 'owner' }) };
  await api.lockBotAgentBinding(transaction, actor, personalBot, teamBinding, teamId);
  assert.deepEqual(calls.map(({ actor, teamId, write, tx }) => [actor.email, teamId, write, tx === transaction]),
    [['owner@example.com', 5, false, false], ['owner@example.com', 5, false, true]]);
  role = 'observer';
  await assert.rejects(api.lockBotAgentBinding(transaction, actor, personalBot, teamBinding, teamId), { status: 403 });
  await assert.rejects(api.validateBotAgentBinding(actor, personalBot, teamBinding), { status: 403 });
});

test('personal Bot runtime resolves canonical and legacy team IDs and rejects stale access', async () => {
  let role = 'member';
  let accessError;
  const selected = { type: 'team', team_id: 5, legacy_id: 8 };
  const { resolveBotAgentConfig } = bindings({
    globalConfigRow: async (id) => id === 108 ? selected : null,
    legacyConfigRow: async (scope, id) => scope === 'team' && id === 8 ? selected : null,
    requireTeamAgentAccess: async () => {
      if (accessError) throw accessError;
      return role;
    },
    readConfig: async (_actor, scope, id) => {
      assert.deepEqual([scope, id], [{ type: 'team', teamId: 5 }, 8]);
      return { agentsMd: 'team prompt' };
    },
  });
  const legacy = { scope: 'user', teamId: null, ownerSsoId: personalBot.owner_sso_id, worktreeAgentConfigId: null, worktreeTeamAgentConfigId: 8 };
  const canonical = { ...legacy, agentConfigId: 108 };
  assert.equal((await resolveBotAgentConfig(legacy)).agentsMd, 'team prompt');
  assert.equal((await resolveBotAgentConfig(canonical)).agentsMd, 'team prompt');
  assert.equal(await resolveBotAgentConfig({ ...canonical, agentConfigId: null }), null);
  assert.equal(await resolveBotAgentConfig({ ...canonical, agentConfigId: 999 }), null);
  role = 'observer';
  assert.equal(await resolveBotAgentConfig(canonical), null);
  for (const code of ['TEAM_NOT_FOUND', 'TEAM_ARCHIVED']) {
    accessError = new UserAgentConfigError(code);
    assert.equal(await resolveBotAgentConfig(canonical), null);
  }
  accessError = new Error('database unavailable');
  await assert.rejects(resolveBotAgentConfig(canonical), /database unavailable/);
});

async function saveWorktree({ row, schema, selection }) {
  const writes = [];
  const source = readFileSync(new URL('../module/user-bots/configuration.ts', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/export /g, '');
  const api = bindings();
  const dependencies = {
    getEditableBotRow: async () => row,
    isGroupReplyMode: () => true, isPlatformButtonStyle: () => true,
    botAgentBinding: api.botAgentBinding, validateBotAgentBinding: async () => {},
    teamAgentConfigSchemaAvailable: async () => schema,
    parseStoredWorktreeActions: () => [], ensureUserBotPlatformButtonStyleSchema: async () => {}, ensureUserBotTopicSchema: async () => {},
    lockBotAgentBinding: async () => {}, lockEditableBot: async () => row, persistCanonicalBotBinding: async () => {},
    withWeaconTransaction: async (callback) => callback({ execute: async (sql, args) => { writes.push({ sql, args }); } }),
    getUserBotRow: async () => row, enrich: async (value) => value,
  };
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const update = new Function(...Object.keys(dependencies), `${code}\nreturn updateUserBotWorktreeConfig;`)(...Object.values(dependencies));
  await update({ actor: { ssoId: 'admin' }, botId: row.id, agentId: null, provider: null,
    repositoryTemplateId: null, userAgentConfigId: null, groupReplyMode: 'update_card', systemPrompt: 'fallback', ...selection });
  assert.equal(writes.length, 1);
  assert.equal((writes[0].sql.match(/\?/g) ?? []).length, writes[0].args.length);
  return writes[0];
}

test('saving on an unmigrated schema avoids the new column and keeps personal binding compatible', async () => {
  const write = await saveWorktree({ row: { ...teamBot, scope: 'user', worktree_team_agent_config_id: undefined }, schema: false });
  assert.doesNotMatch(write.sql, /worktree_team_agent_config_id/);
  assert.ok(write.args.includes('fallback'));
});

test('new-schema saves persist or explicitly clear the team binding without erasing the stored prompt', async () => {
  const added = await saveWorktree({ row: { ...personalBot, system_prompt: 'private prompt', worktree_team_agent_config_id: null },
    schema: true, selection: { teamAgentConfigId: 8, systemPrompt: '' } });
  assert.equal(added.args[3], 8);
  assert.ok(added.args.includes('private prompt'));
  const kept = await saveWorktree({ row: { ...teamBot, system_prompt: 'stored prompt' }, schema: true });
  assert.match(kept.sql, /worktree_team_agent_config_id = \?/);
  assert.equal(kept.args[3], 8);
  assert.ok(!kept.args.includes('fallback'));
  assert.ok(kept.args.includes('stored prompt'));
  const removed = await saveWorktree({ row: teamBot, schema: true, selection: { teamAgentConfigId: null } });
  assert.equal(removed.args[3], null);
  assert.ok(removed.args.includes('fallback'));
});


test('binding rechecks prompt length under the configuration lock after a successful preflight', async () => {
  for (const scope of ['user', 'team']) {
    let prompt = 'safe preflight';
    const api = bindings({
      readConfig: async (_actor, owner, id) => { reads.push({ args: owner.type === 'team' ? [owner.teamId, id] : [id] }); return { agentsMd: prompt }; },
      getTeamAgentConfig: async () => ({ agentsMd: prompt, skills: [] }),
      resolveVisibleUserAgentConfig: async () => ({ agentsMd: prompt, skills: [] }),
      lockTeamAgentConfig: async () => { prompt = 'x'.repeat(16001); },
      lockVisibleUserAgentConfig: async () => { prompt = 'x'.repeat(16001); },
    });
    const row = { ...teamBot, scope, worktree_agent_config_id: scope === 'user' ? 4 : null };
    const selection = { userAgentConfigId: scope === 'user' ? 4 : null, teamAgentConfigId: scope === 'team' ? 8 : null };
    const teamId = await api.validateBotAgentBinding({ ssoId: 'admin' }, row, selection);
    const reads = [];
    const transaction = { queryOne: async (sql, args) => { reads.push({ sql, args }); return { agents_md: prompt }; } };
    await assert.rejects(api.lockBotAgentBinding(transaction, { ssoId: 'admin' }, row, selection, teamId), /16000/);
    assert.equal(reads.length, 1);
    assert.deepEqual(reads[0].args, scope === 'team' ? [5, 8] : [4]);
  }
});
