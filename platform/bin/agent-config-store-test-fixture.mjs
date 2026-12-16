import assert from 'node:assert/strict';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

export const timestamp = '2026-11-27T00:00:00.000Z';
export const admin = { ssoId: 'admin-sso', email: 'admin@example.com', username: 'Admin' };
export const member = { ssoId: 'member-sso', email: 'member@example.com', username: 'Member' };
export const observer = { ssoId: 'observer-sso', email: 'observer@example.com', username: 'Observer' };
export const outsider = { ssoId: 'outsider', email: 'outsider@example.com', username: 'Outsider' };

/** SQL boundary fixture. Production services, validation, ACL and receipt logic remain real. */
export function fixture() {
  let state = {
    teams: new Map([[1, { id: 1, archived_at: null }], [2, { id: 2, archived_at: null }]]),
    members: [{ team_id: 1, user_id: admin.email, role: 'admin' },
      { team_id: 1, user_id: member.email, role: 'member' },
      { team_id: 1, user_id: observer.email, role: 'observer' },
      { team_id: 2, user_id: admin.ssoId, role: 'admin' }],
    settings: new Map(), personal: new Map(), configs: new Map(), requests: new Map(), imports: [], bots: [], changes: [],
    sequence: 0, aliases: new Map(),
  };
  const queries = [];
  const copy = (value) => structuredClone(value);
  const key = (actor, id) => `${actor}:${id}`;
  const duplicate = () => { throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }); };
  async function query(sql, params = []) {
    sql = sql.replace(/\s+/g, ' ').trim();
    assert.equal((sql.match(/\?/g) ?? []).length, params.length, sql);
    queries.push({ sql, params: copy(params) });
    let rows;
    if (sql.startsWith('SELECT selected_team_id FROM weacon_user_settings')) {
      rows = state.settings.has(params[0]) ? [{ selected_team_id: state.settings.get(params[0]) }] : [];
    } else if (sql.startsWith('SELECT name, username, email FROM weacon_users')) rows = [{ name: 'Source owner', username: params[0], email: `${params[0]}@example.com` }];
    else if (sql.startsWith('SELECT id FROM weacon_teams') || sql.startsWith('SELECT archived_at FROM weacon_teams')) rows = [state.teams.get(params[0])].filter(Boolean);
    else if (sql.startsWith('SELECT role FROM weacon_team_members')) {
      const ids = params.slice(1, 1 + (params.length - 1) / 2);
      rows = state.members.filter((m) => m.team_id === params[0] && ids.includes(m.user_id))
        .sort((a, b) => ids.indexOf(a.user_id) - ids.indexOf(b.user_id)).slice(0, 1);
    } else if (sql.startsWith('SELECT input_hash, result_json FROM weacon_agent_config_requests')) {
      rows = [state.requests.get(key(...params))].filter(Boolean);
    } else if (sql.startsWith('SELECT legacy_id FROM weacon_agent_config_legacy_ids')) {
      const prefix = `${params[0]}:`;
      rows = [...state.aliases].filter(([key, globalId]) => key.startsWith(prefix) && globalId === params[1])
        .map(([key]) => ({ legacy_id: Number(key.slice(prefix.length)) }));
    } else if (sql.includes('FROM weacon_agent_config_imports') && !sql.includes('FROM weacon_agent_configs')) {
      rows = state.imports.filter((r) => r.agent_config_id === params[0] && r.importer_sso_id === params[1]);
    } else if (sql.includes('FROM weacon_agent_configs')) {
      rows = [...state.personal.values(), ...state.configs.values()];
      if (sql.includes('legacy.legacy_type = ? AND legacy.legacy_id = ?')) rows = rows.filter((r) => r.type === params[0] && r.legacy_id === params[1]);
      else if (sql.includes('config.id = ?')) rows = rows.filter((r) => r.id === params[0]);
      else if (sql.includes('config.share_token = ?')) rows = rows.filter((r) => r.type === 'personal' && r.share_token === params[0]);
      else if (sql.includes("config.type = 'team'")) rows = rows.filter((r) => r.type === 'team' && r.team_id === params[0]);
      else if (sql.includes('EXISTS')) rows = rows.filter((r) => r.type === 'personal' && (r.owner_sso_id === params[0] || state.imports.some((i) => i.agent_config_id === r.id && i.importer_sso_id === params[1])));
      else if (sql.includes('type = ? AND owner_sso_id = ?')) rows = rows.filter((r) => r.type === params[0] && r.owner_sso_id === params[1]);
    } else if (sql.includes('FROM weacon_user_bots')) {
      rows = state.bots.filter((r) => r.agent_config_id === params[0] && (params.length === 1 || r.owner_sso_id === params[1]));
      if (sql.includes("scope <> 'user'")) rows = rows.filter((r) => r.scope !== 'user');
    } else throw new Error(`Unexpected query: ${sql}`);
    return copy(rows);
  }
  async function execute(sql, params = []) {
    if (state.failWrite) throw new Error('database failure');
    sql = sql.replace(/\s+/g, ' ').trim();
    assert.equal((sql.match(/\?/g) ?? []).length, params.length, sql);
    queries.push({ sql, params: copy(params) });
    if (sql.startsWith('INSERT INTO weacon_agent_config_requests')) {
      const requestKey = key(params[0], params[1]);
      if (!state.requests.has(requestKey)) state.requests.set(requestKey, { input_hash: params[2], result_json: null });
    } else if (sql.startsWith('UPDATE weacon_agent_config_requests')) {
      state.requests.get(key(params[1], params[2])).result_json = params[0];
    } else if (sql.startsWith('INSERT INTO weacon_agent_config_changes')) state.changes.push(copy(params));
    else if (sql.startsWith('INSERT INTO weacon_agent_configs')) {
      const [type, owner_sso_id, team_id, name, agents_md, skills, created_by, updated_by, source_snapshot] = params;
      const target = type === 'team' ? state.configs : state.personal;
      if ([...target.values()].some((r) => r.owner_sso_id === owner_sso_id && r.team_id === team_id && r.name === name)) duplicate();
      const id = ++state.sequence;
      target.set(id, { id, legacy_id: id, type, owner_sso_id, team_id, name, agents_md, skills, created_by, updated_by, source_snapshot,
        share_token: null, revision: 1, created_at: timestamp, updated_at: timestamp });
      return { insertId: id, affectedRows: 1 };
    } else if (sql.startsWith('INSERT INTO weacon_agent_config_legacy_ids')) {
      state.aliases.set(`${params[0]}:${params[1]}`, params[2]);
    } else if (sql.startsWith('UPDATE weacon_agent_configs SET name')) {
      const row = state.configs.get(params[4]) ?? state.personal.get(params[4]);
      Object.assign(row, { name: params[0], agents_md: params[1], skills: params[2], updated_by: params[3], revision: row.revision + 1 });
    } else if (sql.startsWith('UPDATE weacon_user_bots SET agent_config_id = NULL')) {
      for (const bot of state.bots) {
        if (bot.agent_config_id === params[0] && bot.scope === 'user') {
          Object.assign(bot, { agent_config_id: null, worktree_team_agent_config_id: null, config_version: bot.config_version + 1 });
        }
      }
    } else if (sql.startsWith('DELETE FROM weacon_agent_configs')) {
      state.configs.delete(params[0]); state.personal.delete(params[0]);
    } else if (sql.startsWith('UPDATE weacon_agent_configs SET share_token')) {
      state.personal.get(params[1]).share_token = params[0];
    } else if (sql.startsWith('INSERT INTO weacon_agent_config_imports')) {
      if (state.imports.some((r) => r.importer_sso_id === params[0] && r.agent_config_id === params[1])) duplicate();
      state.imports.push({ id: state.imports.length + 1, importer_sso_id: params[0], agent_config_id: params[1] });
    } else if (sql.startsWith('DELETE FROM weacon_agent_config_imports')) {
      state.imports = state.imports.filter((r) => r.agent_config_id !== params[0] || (params.length > 1 && r.importer_sso_id !== params[1]));
    } else throw new Error(`Unexpected mutation: ${sql}`);
    return { insertId: 0, affectedRows: 1 };
  }
  const rds = { queryWeaconRows: query, queryOneWeaconRow: async (...args) => (await query(...args))[0] ?? null,
    executeWeacon: execute,
    withWeaconTransaction: async (fn) => {
      const before = copy(state);
      try { return await fn({ query, queryOne: rds.queryOneWeaconRow, execute }); }
      catch (error) { state = before; throw error; }
    } };
  const load = groupInitializationLoader({ 'module/rds': rds,
    'module/rds/schema': { ensureUserAgentConfigSchema: async () => {},
      agentChatSchemaAvailable: async () => false, orchestratorAgentSchemaAvailable: async () => false },
    'module/teams/service': { listMyTeams: async () => [] },
    'module/agent-configs/bindings': {},
    'module/agent-configs/storage': { ensureUnifiedAgentStorage: async () => {} },
    'module/agent-configs/schema': { ensureTeamAgentConfigSchema: async () => {}, teamAgentConfigSchemaAvailable: async () => true } });
  return { get state() { return state; }, queries, team: load('module/agent-configs/team.ts'),
    personal: load('module/agent-configs/personal.ts'), access: load('module/agent-configs/access.ts'),
    registry: load('module/user-agent-configs/registry.ts'), transaction: { query, queryOne: rds.queryOneWeaconRow, execute },
    service: load('module/agent-configs/service.ts') };
}
