import { botDispatcherTestModules } from './bot-dispatcher-test-modules.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

export function load(file, modules = {}) {
  if (file === 'module/user-bot-gateway/dispatcher.ts') modules = botDispatcherTestModules(modules);
  const result = {};
  const code = ts.transpileModule(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(result, (name) => modules[name]
    ?? (name === '../auth/digital-employees' ? load('module/auth/digital-employees.ts') : {}));
  return result;
}
export const owner = 'owner@example.test';
export const email = 'employee@example.test';
export function fixture() {
  const state = { rows: [], nextId: 1, available: true, principals: false, visible: true, email, calls: 0, message: null, botOwner: owner, enabled: 1, teamId: null,
    allowOthers: false, allowCrossTeam: false, requirementActors: [], requirementAllowed: true, binding: true, identityLocks: 0, absentOwners: new Set() };
  let lock = Promise.resolve();
  const check = (sql, args) => assert.equal((sql.match(/\?/g) ?? []).length, args.length, sql);
  const rows = (sql, args) => {
    check(sql, args);
    if (sql.includes('WHERE employee.feishu_user_id = ?')) return state.rows.filter((row) => row.userId === args[0] && !row.revoked)
      .map((row) => ({ id: row.id, owner_sso_id: row.ownerSsoId, existing_owner_sso_id: state.absentOwners.has(row.ownerSsoId) ? null : row.ownerSsoId }));
    if (sql.includes('WHERE feishu_user_id = ?')) return state.rows.filter((row) => row.userId === args[0] && !row.revoked).slice(0, 2);
    const active = state.rows.filter((row) => row.ownerSsoId === args[0] && !row.revoked);
    if (sql.includes('created_at AS createdAt')) return active.map((row) => ({ id: row.id, email: row.email, createdAt: '2026-11-07T00:00:00Z' }));
    assert.fail(sql);
  };
  const one = async (sql, args) => {
    check(sql, args);
    if (sql.includes('FROM weacon_user_bots')) return state.enabled && state.botOwner === args[1] && state.teamId == null ? { id: 1 } : null;
    if (sql.includes('FROM weacon_user_bot_messages')) return state.message && { sender_kind: 'user', digital_employee_json: state.message,
      bot_id: 1, feishu_chat_id: 'group',
      target_task_id: state.targetTaskId ?? null, target_requirement_id: state.targetRequirementId ?? null,
      card_action_conversation_kind: state.cardActionKind ?? null,
      owner_sso_id: state.botOwner, owner_open_id: 'owner-open', team_id: state.teamId, enabled: state.enabled,
      allow_group_mentions_from_others: state.allowOthers, allow_cross_team_group_mentions: state.allowCrossTeam };
    if (sql.includes('FROM weacon_users')) return state.absentOwners.has(args[0]) ? null : { sso_id: args[0], email: args[0] };
    if (sql.includes('WHERE feishu_user_id = ?')) {
      const found = state.rows.find((row) => row.userId === args[0] && !row.revoked);
      return found ? { ...found, owner_sso_id: found.ownerSsoId } : null;
    }
    const active = state.rows.filter((row) => row.ownerSsoId === args[0] && !row.revoked);
    if (sql.includes('(email = ? OR')) return active.find((row) => row.email === args[1] || row.userId === args[2]) ?? null;
    if (sql.includes('feishu_user_id = ? AND email = ?')) return active.find((row) => row.userId === args[1] && row.email === args[2]) ?? null;
    if (sql.includes('feishu_user_id = ?')) return active.find((row) => row.userId === args[1]) ?? null;
    if (sql.includes('LIMIT 1')) return active[0] ?? null;
    assert.fail(sql);
  };
  const execute = async (sql, args) => {
    check(sql, args);
    if (sql.includes('INSERT INTO weacon_digital_employee_principals')) state.identityLocks++;
    else if (sql.startsWith('INSERT')) state.rows.push({ id: String(state.nextId++), ownerSsoId: args[0], email: args[1], userId: args[2] });
    else if (sql.startsWith('UPDATE')) {
      const row = state.rows.find((row) => row.id === args[0] && row.ownerSsoId === args[1]);
      if (row) row.revoked = true;
    } else assert.fail(sql);
  };
  const rds = { queryWeaconRows: async (...args) => rows(...args), queryOneWeaconRow: one,
    withWeaconTransaction: async (fn) => {
      const previous = lock;
      let release; lock = new Promise((resolve) => { release = resolve; });
      await previous;
      try { return await fn({ query: async (...args) => rows(...args), queryOne: one, execute }); } finally { release(); }
    } };
  const schema = { digitalEmployeesSchemaAvailable: async () => state.available,
    digitalEmployeePrincipalsSchemaAvailable: async () => state.available && state.principals,
    ensureDigitalEmployeesSchema: async () => { if (!state.available) throw Error('migration 066'); } };
  const lark = { resolveLarkUserByEmail: async (value) => state.visible ? { userId: value === email ? 'user-employee' : 'user-second' } : null,
    resolveEmailByUserId: async () => { state.calls++; return state.email; } };
  const auth = load('module/auth/digital-employees.ts', { '../rds': rds, '../rds/schema': schema, '../lark/users': lark });
  const teams = { resolveRequirementForTask: async (_id, actor) => {
    state.requirementActors.push(actor);
    if (!state.requirementAllowed) throw Error('团队不存在');
    return { id: 7, team_id: 1 };
  } };
  const gateway = load('module/user-bot-gateway/digital-employees.ts', { '../rds': rds, '../rds/schema': schema,
    '../auth/digital-employees': auth, '../lark/users': lark, '../teams': teams,
    '../lark/user-email-cache': { resolveCachedEmailByUserId: async (userId) => state.cachedEmail ?? lark.resolveEmailByUserId(userId) },
    './group-worktrees': { getGroupWorktreeBinding: async () => state.binding ? { owner_sso_id: state.botOwner, requirement_id: 7 } : null } });
  const access = load('module/user-bot-gateway/group-tasks-access.ts', { './digital-employees': gateway,
    '../auth/digital-employees': auth, '../teams': teams });
  const config = { id: 1, ownerSsoId: owner, ownerOpenId: 'owner-open', allowGroupMentionsFromOthers: false, allowCrossTeamGroupMentions: false };
  return { state, rds, schema, auth, gateway, access, config };
}
