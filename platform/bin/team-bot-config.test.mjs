import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const codeCache = new Map();
const actor = { ssoId: 'admin-b', email: 'admin-b@example.com', username: 'B' };

// Exercise the real authorization, transaction and configuration services with an isolated DB double.
// No RDS, Lark, or live DevBox is contacted.
function fixture() {
  const state = {
    bot: { id: 7, scope: 'team', team_id: 3, owner_sso_id: 'owner-a', owner_open_id: 'open-a',
      app_id: 'app', app_secret_encrypted: 'encrypted', config_version: 1, conversation_enabled: 1,
      agent_id: 'box-a', task_id: 'task-a', provider: 'codex', worktree_agent_config_id: null,
      worktree_welcome_text: '', worktree_welcome_actions_json: null, help_actions_json: null },
    members: { 'admin-b@example.com': 'admin', 'owner-a': 'admin' }, archived: false,
    pool: ['box-a'], shared: ['box-a', 'box-b'], writes: [], resolvedOwners: [],
    configs: new Map(), failGroupWrite: false, onResolve: null, onTransaction: null,
  };
  const clone = (v) => structuredClone(v);
  async function queryOne(sql, values) {
    if (sql.includes('FROM weacon_user_bots')) {
      if (values[0] !== state.bot.id || (values.length > 1 && values[1] !== state.bot.owner_sso_id)) return null;
      return clone(state.bot);
    }
    if (sql.includes('FROM weacon_teams team')) {
      if (values.at(-1) !== 3) return null;
      const ids = values.slice(0, (values.length - 1) / 2);
      return { role: ids.map((id) => state.members[id]).find(Boolean) ?? null, archived_at: state.archived ? new Date() : null };
    }
    if (sql.includes('FROM weacon_user_agent_configs')) {
      const config = state.configs.get(`${state.bot.owner_sso_id}:${values[0]}`);
      return config ? { agents_md: config.agentsMd } : null;
    }
    if (sql.includes('FROM weacon_requirement_templates')) {
      assert.match(sql, /FOR UPDATE/);
      return state.templateDeleted ? null : { team_id: values[0] === 30 ? 3 : 99 };
    }
    if (sql.includes('FROM weacon_agents')) return state.shared.includes(values.at(-1)) ? { agent_id: values.at(-1) } : null;
    throw new Error(`unexpected queryOne: ${sql}`);
  }
  async function query(sql, values) {
    if (sql.includes('FROM weacon_devbox_team_shares')) return values[0] === 3
      ? state.shared.filter((id) => values.slice(1).includes(id)).map((agent_id) => ({ agent_id })) : [];
    if (sql.includes('FROM weacon_agents')) return state.shared.includes(values.at(-1)) ? [{ default_ai_agent_provider: 'codex' }] : [];
    if (sql.includes('FROM weacon_tasks')) return values[0] === 'task-b' ? [{ agent_id: 'box-b', status: 'ready', archived_at: null }] : [];
    if (sql.includes('FROM weacon_user_bots')) return [clone(state.bot)];
    throw new Error(`unexpected query: ${sql}`);
  }
  async function execute(sql, values) {
    assert.equal((sql.match(/\?/g) ?? []).length, values.length, sql);
    state.writes.push({ sql, values: clone(values) });
    if (sql.startsWith('DELETE FROM weacon_user_bot_devboxes')) state.pool = [];
    else if (sql.startsWith('INSERT INTO weacon_user_bot_devboxes')) state.pool[values[2]] = values[1];
    else if (sql.includes('SET agent_config_id = ?')) { state.bot.agent_config_id = values[0]; }
    else if (sql.includes('UPDATE weacon_user_bots')) {
      if (sql.includes('SET worktree_agent_id')) {
        if (state.failGroupWrite) throw new Error('injected database failure');
        const keys = ['worktree_agent_id', 'worktree_provider', 'worktree_agent_config_id', 'repository_template_id',
          'allow_group_mentions_from_others', 'allow_cross_team_group_mentions', 'group_reply_mode', 'group_platform_button_style',
          'topic_auto_reply_enabled', 'topic_auto_reply_scope', 'topic_auto_reply_chat_ids', 'system_prompt', 'worktree_welcome_text', 'worktree_welcome_actions_json'];
        keys.forEach((key, index) => { if (values[index] !== null || ![7, 8, 9, 10].includes(index)) state.bot[key] = values[index]; });
      } else if (sql.includes('SET help_text')) {
        [state.bot.help_text, state.bot.help_actions_json] = values;
      } else if (sql.includes('SET owner_open_id')) {
        state.bot.owner_open_id = values[0];
        if (sql.includes('agent_id = ?')) {
          [, state.bot.conversation_enabled, state.bot.agent_id, state.bot.task_id, state.bot.provider, state.bot.system_prompt] = values;
        } else state.bot.conversation_enabled = 1;
      } else if (sql.includes('conversation_enabled = 0')) state.bot.conversation_enabled = 0;
      state.bot.config_version++;
    }
    return { affectedRows: 1 };
  }
  const db = { queryOneWeaconRow: queryOne, queryWeaconRows: query, executeWeacon: execute,
    withWeaconTransaction: async (fn) => {
      const before = clone({ bot: state.bot, pool: state.pool, writes: state.writes });
      state.onTransaction?.();
      try { return await fn({ queryOne, query, execute }); }
      catch (error) { Object.assign(state, before); throw error; }
    } };
  const modules = {
    'server-only': {}, '../rds': db,
    '../agent-configs/access': {}, '../agent-configs/files': {},
    '../agent-configs/storage': { ensureUnifiedAgentStorage: async () => {} },
    '../agent-configs/store': {
      readConfig: async (actor, _owner, id) => { const config = state.configs.get(`${actor.ssoId}:${id}`); if (!config) throw new Error('Agent 不存在或当前用户不可访问'); return config; },
      legacyConfigRow: async (_type, id) => ({ id }),
    },
    '../agent-configs/schema': { teamAgentConfigSchemaAvailable: async () => false },
    '../agent-configs/team': {},
    '../rds/schema': { ensureWeaconSchema: async () => {}, ensureUserBotPlatformButtonStyleSchema: async () => {}, ensureUserBotTopicSchema: async () => {} },
    '../auth/users': { getUserBySsoId: async (id) => { state.resolvedOwners.push(id); return { email: `${id}@example.com` }; } },
    '../teams/http': { teamActorIds: (id) => [...new Set([id.email, id.ssoId].filter(Boolean))] },
    '../tasks/providers': { isChatProvider: (value) => ['codex', 'claude-code', 'traex', 'pi'].includes(value) },
    '../user-agent-configs/registry': {
      resolveVisibleUserAgentConfig: async (id, config) => state.configs.get(`${id}:${config}`) ?? null,
      lockVisibleUserAgentConfig: async (_transaction, id, config) => {
        if (!state.configs.has(`${id}:${config}`)) throw new Error('Agent 不存在或当前用户不可访问');
      },
    },
    './registry': { getUserBotRow: (owner, id) => queryOne('SELECT * FROM weacon_user_bots WHERE id = ? AND owner_sso_id = ?', [id, owner]),
      enrich: async (row) => ({ ...row, configVersion: row.config_version }),
      isGroupReplyMode: (value) => ['update_card', 'replace_with_new_card'].includes(value) },
    './credentials': { decryptBotSecret: () => 'secret' },
    './lark-app': { resolveLarkOpenIdByEmail: async (_app, _secret, email) => {
      assert.equal(email, 'owner-a@example.com');
      state.onResolve?.();
      return 'open-a';
    } },
  };
  function load(name) {
    if (modules[name]) return modules[name];
    assert.ok(name.startsWith('./'), `unexpected dependency: ${name}`);
    const file = `module/user-bots/${name.slice(2)}.ts`;
    if (!codeCache.has(file)) codeCache.set(file, ts.transpileModule(read(file), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText);
    const exports = modules[name] = {};
    new Function('exports', 'require', codeCache.get(file))(exports, load);
    return exports;
  }
  return { state, config: load('./configuration'), access: load('./config-access'), teams: load('./team-registry') };
}

const group = { actor, botId: 7, expectedConfigVersion: 1, agentId: 'box-b', agentIds: ['box-b', 'box-a'], provider: 'codex',
  repositoryTemplateId: 30, userAgentConfigId: null, allowGroupMentionsFromOthers: true, allowCrossTeamGroupMentions: true,
  groupReplyMode: 'replace_with_new_card', groupPlatformButtonStyle: 'text',
  topicAutoReply: { topicAutoReplyEnabled: true, topicAutoReplyScope: 'selected', topicAutoReplyChatIds: ['oc_team'] },
  systemPrompt: 'team prompt', worktreeWelcomeText: 'hello team', worktreeWelcomeActions: [{ type: 'url', label: 'Docs', value: 'https://example.com' }] };
const target = { actor, botId: 7, expectedConfigVersion: 1, enabled: true, agentId: 'box-b', taskId: 'task-b', provider: 'codex', systemPrompt: 'prompt' };
const mutations = [
  ['group', (f) => f.config.updateUserBotWorktreeConfig(group)],
  ['target', (f) => f.config.updateUserBotTarget(target)],
  ['help', (f) => f.config.updateUserBotHelpText(actor, 7, 'help', [], 1)],
  ['disable', (f) => f.config.disableUserBot(actor, 7, '', 1)],
  ['reconnect', (f) => f.config.reconnectUserBot(actor, 7, 1)],
  ['pool', (f) => f.teams.updateTeamBotDevboxes({ actor, botId: 7, teamId: 3, agentIds: ['box-b'], expectedConfigVersion: 1 })],
];

for (const [name, save] of mutations) {
  test(`non-owner admin can save ${name} without changing owner identity`, async () => {
    const f = fixture();
    const result = await save(f);
    assert.equal(result.canEditConfig, true);
    assert.equal(f.state.bot.owner_sso_id, 'owner-a');
    assert.equal(f.state.bot.owner_open_id, 'open-a');
    assert.equal(f.state.bot.config_version, 2);
    assert.ok(f.state.writes.length);
    assert.ok(f.state.writes.every(({ sql }) => !sql.includes('weacon_user_bot_group_worktrees')));
    assert.ok(f.state.resolvedOwners.every((id) => id === 'owner-a'));
  });
  test(`${name} rejects member, observer, removed admin, archived team, and foreign owner`, async () => {
    for (const role of ['member', 'observer', undefined, 'archived', 'personal']) {
      const f = fixture();
      if (role === 'archived') f.state.archived = true;
      else if (role === 'personal') f.state.bot.scope = 'user';
      else f.state.members[actor.email] = role;
      await assert.rejects(save(f), (error) => [403, 404].includes(error.status));
      assert.deepEqual(f.state.writes, []);
      assert.deepEqual(f.state.resolvedOwners, []);
    }
  });
  test(`${name} rejects a stale version without partial writes`, async () => {
    const f = fixture();
    f.state.bot.config_version = 2;
    await assert.rejects(save(f), (error) => error.status === 409);
    assert.deepEqual(f.state.writes, []);
    assert.deepEqual(f.state.pool, ['box-a']);
  });
}

test('group config and ordered pool are committed together and all settings survive', async () => {
  const f = fixture();
  await f.config.updateUserBotWorktreeConfig(group);
  assert.deepEqual(f.state.pool, ['box-b', 'box-a']);
  assert.equal(f.state.bot.worktree_agent_id, 'box-b');
  assert.equal(f.state.bot.repository_template_id, 30);
  assert.equal(f.state.bot.allow_cross_team_group_mentions, 1);
  assert.equal(f.state.bot.group_platform_button_style, 'text');
  assert.equal(f.state.bot.group_reply_mode, 'replace_with_new_card');
  assert.equal(f.state.bot.topic_auto_reply_enabled, 1);
  assert.deepEqual(JSON.parse(f.state.bot.topic_auto_reply_chat_ids), ['oc_team']);
  assert.deepEqual(JSON.parse(f.state.bot.worktree_welcome_actions_json), group.worktreeWelcomeActions);
  assert.equal(f.state.bot.system_prompt, 'team prompt');
  const failed = fixture();
  failed.state.failGroupWrite = true;
  await assert.rejects(failed.config.updateUserBotWorktreeConfig(group), /injected database failure/);
  assert.deepEqual(failed.state.pool, ['box-a']);
  assert.equal(failed.state.bot.config_version, 1);
});

test('group saves reject foreign resources and a mismatched pool route', async () => {
  for (const patch of [{ agentIds: ['foreign'] }, { repositoryTemplateId: 99 }, { agentId: 'foreign' }, { agentIds: ['box-a'] }]) {
    const f = fixture();
    await assert.rejects(f.config.updateUserBotWorktreeConfig({ ...group, ...patch }));
    assert.deepEqual(f.state.writes, []);
  }
  const f = fixture();
  await assert.rejects(f.teams.updateTeamBotDevboxes({ actor, botId: 7, teamId: 99, agentIds: ['box-b'] }), (error) => error.status === 404);
  assert.deepEqual(f.state.writes, []);
});

test('group saves reject a repository template deleted before the write transaction', async () => {
  const f = fixture();
  f.state.onTransaction = () => { f.state.templateDeleted = true; };
  await assert.rejects(f.config.updateUserBotWorktreeConfig(group), /仓库模板不存在或已被删除/);
  assert.deepEqual(f.state.writes, []);
  assert.deepEqual(f.state.pool, ['box-a']);
});

test('team Bots require a team snapshot for new choices and can retain a historical personal binding', async () => {
  const config = { agentsMd: 'instructions' };
  const fresh = fixture();
  fresh.state.configs.set('owner-a:42', config);
  fresh.state.configs.set(`${actor.ssoId}:42`, config);
  await assert.rejects(fresh.config.updateUserBotWorktreeConfig({ ...group, userAgentConfigId: 42 }), /快照导入团队/);
  assert.deepEqual(fresh.state.writes, []);
  const existing = fixture();
  existing.state.configs.set('owner-a:42', config);
  existing.state.bot.worktree_agent_config_id = 42;
  existing.state.bot.system_prompt = 'private prompt';
  await existing.config.updateUserBotWorktreeConfig({ ...group, userAgentConfigId: 42 });
  assert.equal(existing.state.bot.worktree_agent_config_id, 42);
  assert.equal(existing.state.bot.system_prompt, 'private prompt');
});

test('authorization is rechecked if an admin is demoted while resolving Lark identity', async () => {
  const f = fixture();
  f.state.onResolve = () => { f.state.members[actor.email] = 'member'; };
  await assert.rejects(f.config.updateUserBotTarget(target), (error) => error.status === 403);
  assert.deepEqual(f.state.writes, []);
});

test('demoted creator has no special team editing permission; personal owners retain access', async () => {
  const f = fixture();
  f.state.bot.owner_sso_id = actor.ssoId;
  f.state.members[actor.email] = 'member';
  await assert.rejects(f.config.updateUserBotHelpText(actor, 7, 'denied'), (error) => error.status === 403);
  f.state.bot.scope = 'user';
  await f.config.updateUserBotHelpText(actor, 7, 'personal');
  assert.equal(f.state.bot.help_text, 'personal');
});

test('list response grants edit capability only to current admins', async () => {
  const f = fixture();
  assert.equal((await f.teams.listTeamBots(3, [actor.email]))[0].canEditConfig, true);
  f.state.members[actor.email] = 'member';
  assert.equal((await f.teams.listTeamBots(3, [actor.email]))[0].canEditConfig, false);
});

test('second admin cannot overwrite a configuration saved against the same version', async () => {
  const f = fixture();
  await f.config.updateUserBotHelpText(actor, 7, 'first', [], 1);
  await assert.rejects(f.config.updateUserBotHelpText(actor, 7, 'second', [], 1), (error) => error.status === 409);
  assert.equal(f.state.bot.help_text, 'first');
});

test('legacy callers may omit version; invalid supplied versions are rejected', async () => {
  const f = fixture();
  await f.config.updateUserBotHelpText(actor, 7, 'legacy');
  for (const version of [null, '2', -1, 0, 1.5, NaN]) {
    await assert.rejects(f.config.updateUserBotHelpText(actor, 7, 'bad', [], version), (error) => error.status === 400);
  }
  assert.equal(f.state.bot.help_text, 'legacy');
});

function loadConfigRoute(file, f, overrides = {}) {
  const dependencies = {
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => actor },
    '@/module/user-bots/config-access': f.access,
    '@/module/user-bots/configuration': f.config,
    '@/module/user-bots/registry': { getUserBotRow: async () => null },
    '@/module/user-bots/team-registry': {},
    '@/module/user-bot-gateway/runtime': {},
    '@/module/teams/http': {},
    '@/module/agents/registry': {},
    '@/module/agents/access': {},
    '@/module/tasks/providers': {},
    '@/module/user-bots/worktree-welcome': { parseWorktreeWelcomeActions: (actions) => actions },
    ...overrides,
  };
  const exports = {};
  if (!codeCache.has(file)) codeCache.set(file, ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  new Function('exports', 'require', codeCache.get(file))(exports, (name) => {
    assert.ok(Object.hasOwn(dependencies, name), name);
    return dependencies[name];
  });
  return exports;
}

test('configuration HTTP routes return 403/409 and preserve the owner-only delete boundary', async () => {
  const f = fixture();
  let dispatches = 0;
  const help = loadConfigRoute('app/api/user/bots/[botId]/help-config/route.ts', f);
  const targetRoute = loadConfigRoute('app/api/user/bots/[botId]/route.ts', f, {
    '@/module/agents/registry': { dispatchAction: async () => { dispatches++; throw new Error('must authorize first'); } },
  });
  const reconnect = loadConfigRoute('app/api/user/bots/[botId]/reconnect/route.ts', f);
  const params = { params: { botId: '7' } };
  const request = (method, body) => new Request('https://example.com/api/bots/7', { method, body: JSON.stringify(body) });
  f.state.members[actor.email] = 'member';
  assert.equal((await help.PUT(request('PUT', { helpText: 'denied' }), params)).status, 403);
  assert.equal((await reconnect.POST(request('POST', {}), params)).status, 403);
  assert.equal((await targetRoute.PATCH(request('PATCH', { enabled: true, ...target }), params)).status, 403);
  assert.equal(dispatches, 0);
  f.state.members[actor.email] = 'admin';
  assert.equal((await help.PUT(request('PUT', { helpText: 'saved', expectedConfigVersion: 1 }), params)).status, 200);
  assert.equal((await help.PUT(request('PUT', { helpText: 'stale', expectedConfigVersion: 1 }), params)).status, 409);
  assert.equal((await targetRoute.DELETE(request('DELETE', {}), params)).status, 404);
  assert.equal(f.state.bot.help_text, 'saved');
});

function personalWorktreeRoute() {
  const f = fixture();
  Object.assign(f.state.bot, { scope: 'user', team_id: null, owner_sso_id: actor.ssoId, repository_template_id: 30 });
  const listedTeams = [];
  const saves = [];
  const route = loadConfigRoute('app/api/user/bots/[botId]/worktree-config/route.ts', f, {
    '@/module/repository-templates': { listRepositoryTemplates: async (teamId) => {
      listedTeams.push(teamId);
      return teamId === 3 ? [{ id: 30 }] : [];
    } },
    '@/module/agent-configs/files': { UserAgentConfigError: class extends Error {} },
    '@/module/user-bots/configuration': { updateUserBotWorktreeConfig: async (input) => {
      saves.push(input);
      f.state.beforeService?.();
      return f.config.updateUserBotWorktreeConfig(input);
    } },
    '@/module/user-bots/registry': { isGroupReplyMode: (mode) => mode === 'update_card' },
    '@/module/user-bots/platform-button-style': {},
    '@/module/user-bots/topic-auto-reply': { parseTopicAutoReplyConfig: () => undefined },
  });
  const save = (fields = {}) => route.PUT(new Request('https://example.com/api/bots/7/worktree-config', {
    method: 'PUT', body: JSON.stringify({ repositoryTemplateId: 30, replyMode: 'update_card', systemPrompt: '', ...fields }),
  }), { params: { botId: '7' } });
  return { ...f, save, saves, listedTeams };
}

test('personal Bot can retain its repository template without selecting the template team', async () => {
  for (const teamId of [null, 8]) {
    const f = personalWorktreeRoute();
    assert.equal((await f.save({ teamId })).status, 200);
    assert.deepEqual(f.listedTeams, []);
    assert.equal(f.state.bot.repository_template_id, 30);
    assert.equal(f.saves[0].expectedConfigVersion, 1);
  }
  const replacement = personalWorktreeRoute();
  assert.equal((await replacement.save({ teamId: 8, repositoryTemplateId: 31 })).status, 400);
  assert.deepEqual(replacement.listedTeams, [8]);
  assert.deepEqual(replacement.saves, []);
});

test('retaining a template still checks the Bot version and template under the transaction', async () => {
  const stale = personalWorktreeRoute();
  assert.equal((await stale.save({ expectedConfigVersion: 2 })).status, 409);
  assert.deepEqual(stale.saves, []);

  const raced = personalWorktreeRoute();
  raced.state.beforeService = () => { Object.assign(raced.state.bot, { config_version: 2, repository_template_id: 31 }); };
  assert.equal((await raced.save()).status, 409);
  assert.equal(raced.state.bot.repository_template_id, 31);
  assert.deepEqual(raced.state.writes, []);

  const deleted = personalWorktreeRoute();
  deleted.state.onTransaction = () => { deleted.state.templateDeleted = true; };
  assert.equal((await deleted.save()).status, 400);
  assert.deepEqual(deleted.state.writes, []);
});

test('Bot binding aborts if the Agent was removed after preflight validation', async () => {
  const f = fixture();
  f.state.bot.worktree_agent_config_id = 42;
  f.state.configs.set('owner-a:42', { agentsMd: 'instructions' });
  f.state.configs.set(`${actor.ssoId}:42`, { agentsMd: 'instructions' });
  f.state.onTransaction = () => f.state.configs.delete('owner-a:42');
  await assert.rejects(f.config.updateUserBotWorktreeConfig({ ...group, userAgentConfigId: 42 }), /Agent 不存在/);
  assert.deepEqual(f.state.writes, []);
});
