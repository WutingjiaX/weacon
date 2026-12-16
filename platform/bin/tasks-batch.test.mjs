import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './polling-fixture.mjs';

function fixture() {
  const queries = [], checks = [];
  let identity = { ssoId: 'member', email: 'member@example.com' };
  let allowed = ['own', 'shared'];
  const access = load('module/agents/access.ts', {
    'server-only': {},
    './status-sql': load('module/agents/status-sql.ts', {}),
    '../rds': { queryWeaconRows: async (sql, args) => {
      checks.push({ sql, args });
      return allowed.map((agent_id) => ({ agent_id }));
    } },
    '../rds/schema': { ensureDevboxSharingSchema: async () => {} },
    '../teams/http': { teamActorIds: (actor) => [actor.ssoId, actor.email] },
    './registry': { getAgent: async (id) => ({ agent_id: id }) },
  });
  const registry = load('module/tasks/registry.ts', {
    'server-only': {}, './session-state-store.mjs': { createSessionStateStore: () => ({}) },
    './providers': {},
    './chat-fork-store': {},
    '../rds/schema': { ensureTaskRequirementSchema: async () => {} },
    '../rds': { queryWeaconRows: async (sql, args) => {
      queries.push({ sql, args });
      return [{ task_id: 'colleague-task', agent_id: 'shared', owner_sso_id: 'colleague' }];
    } },
  });
  const route = load('app/api/tasks/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => identity ? { value: 'session' } : undefined }) },
    'node:crypto': {}, '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => identity },
    '@/module/tasks/dispatch-worktree': {}, '@/module/tasks/registry': registry,
    '@/module/teams': {}, '@/module/teams/errors': { TeamError: class extends Error {} },
    '@/module/teams/http': {}, '@/module/team-repositories': {}, '@/module/analytics/events': {},
    '@/module/agents/access': access,
  });
  return { queries, checks, registry, access, get: (query) => route.GET({ url: `http://localhost/api/tasks${query}` }),
    deny: () => { allowed = ['own']; }, logout: () => { identity = null; } };
}

test('a task batch checks DevBox access once and uses one parameterized task query across all creators', async () => {
  const f = fixture();
  const result = await f.get('?agentIds=own,shared,own&agentIds=shared');
  assert.equal(result.status, 200);
  assert.equal(result.body.tasks[0].owner_sso_id, 'colleague');
  assert.equal(f.checks.length, 1);
  assert.equal(f.queries.length, 1);
  assert.deepEqual(f.checks[0].args, ['own', 'shared', 'member', 'member@example.com', 'member', 'member@example.com', 'member', 'member@example.com']);
  assert.match(f.checks[0].sql, /team\.archived_at IS NULL/);
  assert.match(f.checks[0].sql, /member\.role IN \('admin', 'member'\)/);
  assert.match(f.queries[0].sql, /task\.agent_id IN \(\?,\?\)/);
  assert.doesNotMatch(f.queries[0].sql, /task\.owner_sso_id = \?/);
  assert.deepEqual(f.queries[0].args, ['own', 'shared']);
  assert.equal((f.checks[0].sql.match(/\?/g) ?? []).length, f.checks[0].args.length);
});

test('a revoked or unknown DevBox rejects the entire batch before any task read', async () => {
  const f = fixture(); f.deny();
  assert.equal((await f.get('?agentIds=own,shared')).status, 403);
  assert.equal((await f.get('?agentIds=unknown')).status, 403);
  assert.equal(f.queries.length, 0);
});

test('archived batches preserve the active/archived boundary and an empty batch never falls back to owner tasks', async () => {
  const f = fixture();
  assert.equal((await f.get('?agentIds=own,shared&archived=true')).status, 200);
  assert.match(f.queries[0].sql, /task\.archived_at IS NOT NULL/);
  assert.match(f.queries[0].sql, /task\.workspace_kind = 'task'/);
  assert.deepEqual(await f.registry.listTasks('member', [], false, true), []);
  assert.equal(f.queries.length, 1);
  for (const query of ['?agentIds=', '?agentIds=,%20,', '?agentId=own&agentIds=shared']) {
    assert.equal((await f.get(query)).status, 400);
  }
  assert.equal(f.queries.length, 1);
});

test('legacy single-agent and owner-only callers keep their existing scope; unauthenticated calls do not read', async () => {
  const f = fixture();
  assert.equal((await f.get('?agentId=shared')).status, 200);
  assert.deepEqual(f.queries[0].args, ['shared']);
  assert.match(f.queries[0].sql, /task\.agent_id = \?/);
  assert.doesNotMatch(f.queries[0].sql, /task\.owner_sso_id = \?/);
  assert.equal((await f.get('')).status, 200);
  assert.deepEqual(f.queries[1].args, ['member']);
  assert.match(f.queries[1].sql, /task\.owner_sso_id = \?/);
  f.logout();
  assert.equal((await f.get('?agentIds=own,shared')).status, 401);
  assert.equal(f.queries.length, 2);
});
