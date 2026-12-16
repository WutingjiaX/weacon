import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, timestamp, admin, member, observer, outsider } from './agent-config-store-test-fixture.mjs';

const files = { agentsMd: '# Agent\nOriginal instructions', skills: [{ path: 'review/SKILL.md', content: 'Original skill' }] };
const source = (f, actor = admin, requestId = 'personal-source') => f.personal.createPersonalConfig(actor,
  { operation: 'create', requestId, name: 'Personal Agent', ...files });
const snapshot = (f, config, actor = admin, overrides = {}) => f.team.importPersonalAgentToTeam(actor, 1,
  { operation: 'import-from-personal', requestId: 'team-snapshot', name: 'Team Agent', sourceId: config.id, sourceVersion: config.version, ...overrides });
const rejectsCode = (promise, code) => assert.rejects(promise, (error) => error.code === code);

test('team creation defaults to the authenticated user selection, while explicit teams and personal defaults remain stable', async () => {
  const f = fixture();
  f.state.settings.set(admin.ssoId, 2);
  f.state.settings.set(observer.ssoId, 1);
  const input = { operation: 'create', scope: 'team', name: 'Selected team Agent', requestId: 'selected-team', ...files };
  const created = await f.service.operateAgentConfig(admin, input, 'source-chat');
  assert.equal(created.agent.teamId, 2);
  assert.equal(created.agent.scope, 'team');
  assert.equal(created.agent.createdBy, admin.ssoId);
  assert.equal(created.effective, 'new-chat');
  assert.deepEqual(f.state.changes[0].slice(0, 5), ['team', created.agent.id, 2, admin.ssoId, 'create']);
  assert.equal(f.state.changes[0][7], 'source-chat');
  assert.equal((await f.service.operateAgentConfig(admin, input)).agent.id, created.agent.id);
  assert.deepEqual(f.queries.filter((q) => q.sql.includes('FROM weacon_user_settings')).map((q) => q.params),
    [[admin.ssoId], [admin.ssoId]]);

  f.queries.length = 0;
  const explicit = await f.service.operateAgentConfig(admin, { ...input, teamId: 1, requestId: 'explicit-team' });
  assert.equal(explicit.agent.teamId, 1);
  const personal = await f.service.operateAgentConfig(admin, { operation: 'create', name: 'Personal default', requestId: 'personal-default' });
  assert.equal(personal.agent.scope, 'personal');
  assert.equal(personal.agent.teamId, undefined);
  assert.ok(!f.queries.some((q) => q.sql.includes('FROM weacon_user_settings')));

  f.state.settings.set(admin.ssoId, 1);
  await rejectsCode(f.service.operateAgentConfig(admin, input), 'REQUEST_CONFLICT');
  assert.equal((await f.service.operateAgentConfig(admin, { ...input, teamId: 2 })).agent.id, created.agent.id);
  assert.equal(f.state.configs.size, 2, 'changing selection cannot create a second Agent for the same request');
});

test('missing selection, invalid explicit teams, stale membership and archived teams cannot bypass creation checks', async () => {
  const f = fixture();
  const input = { operation: 'create', scope: 'team', name: 'Team Agent', requestId: 'create' };
  await rejectsCode(f.service.operateAgentConfig(admin, input), 'TEAM_SELECTION_REQUIRED');
  f.state.settings.set(admin.ssoId, null);
  await rejectsCode(f.service.operateAgentConfig(admin, input), 'TEAM_SELECTION_REQUIRED');
  f.state.settings.set(admin.ssoId, 1);
  for (const teamId of [null, 0, -1, '1', 1.5]) {
    await assert.rejects(f.service.operateAgentConfig(admin, { ...input, teamId }), /teamId 必须是正整数/);
  }
  await assert.rejects(f.service.operateAgentConfig(admin, { operation: 'list', scope: 'team' }), /teamId 必须是正整数/);
  for (const actor of [observer, outsider]) {
    f.state.settings.set(actor.ssoId, 1);
    await rejectsCode(f.service.operateAgentConfig(actor, input), actor === observer ? 'TEAM_AGENT_READ_ONLY' : 'TEAM_NOT_FOUND');
  }
  await rejectsCode(f.service.operateAgentConfig(member, { ...input, teamId: 2 }), 'TEAM_NOT_FOUND');
  f.state.teams.get(1).archived_at = timestamp;
  await rejectsCode(f.service.operateAgentConfig(admin, input), 'TEAM_ARCHIVED');
  f.state.settings.set(admin.ssoId, 999);
  await rejectsCode(f.service.operateAgentConfig(admin, input), 'TEAM_NOT_FOUND');
  assert.equal(f.state.configs.size, 0);
  assert.equal(f.state.personal.size, 0);
  assert.equal(f.state.requests.size, 0);
});

test('team snapshot survives source edits and deletion without retaining an import reference', async () => {
  const f = fixture();
  const personal = await source(f);
  const imported = await snapshot(f, personal);
  const updated = await f.personal.updatePersonalConfig(admin, personal.id,
    { expectedVersion: personal.version, agentsMd: 'Changed source', skills: [] });
  await f.personal.deletePersonalConfig(admin, personal.id, { operation: 'delete', expectedVersion: updated.version });
  assert.equal(f.state.personal.size, 0);
  assert.equal(f.state.imports.length, 0);
  const actual = await f.team.getTeamAgentConfig(admin, 1, imported.id);
  assert.equal(actual.agentsMd, files.agentsMd);
  assert.deepEqual(actual.skills, files.skills);
  assert.equal(actual.readonly, false);
  assert.deepEqual(actual.sourceSnapshot, { id: personal.id, name: personal.name, version: personal.version });
  const changedTeam = await f.team.updateTeamAgentConfig(admin, 1, actual.id,
    { expectedVersion: actual.version, agentsMd: 'Independent team change' });
  assert.equal(changedTeam.agentsMd, 'Independent team change');
});

test('a readable personal symlink can be snapshotted, and source permission is rechecked under lock', async () => {
  const f = fixture();
  const owner = { ssoId: 'external-owner', email: 'external@example.com', username: 'Owner' };
  const personal = await source(f, owner);
  const token = await f.personal.sharePersonalConfig(owner, personal.id, { operation: 'share', expectedVersion: personal.version });
  const linked = await f.personal.importPersonalConfig(admin,
    { operation: 'import', requestId: 'personal-link', shareToken: token, mode: 'symlink' });
  assert.equal(linked.readonly, true);
  await rejectsCode(f.personal.updatePersonalConfig(admin, linked.id, { expectedVersion: linked.version, agentsMd: 'overwrite' }), 'READ_ONLY');
  const imported = await snapshot(f, linked);
  assert.equal(imported.readonly, false);
  await f.personal.deletePersonalConfig(admin, linked.id, { operation: 'unlink', expectedVersion: linked.version });
  await rejectsCode(snapshot(f, linked, admin, { requestId: 'after-unlink', name: 'Forbidden copy' }), 'AGENT_NOT_FOUND');
  assert.equal((await f.team.getTeamAgentConfig(admin, 1, imported.id)).agentsMd, files.agentsMd);
  assert.equal(f.state.configs.size, 1);
});

test('members can create, import and manage team Agents created by other people', async () => {
  const f = fixture();
  const config = await f.team.createTeamAgentConfig(admin, 1, { requestId: 'create', name: 'Team Agent' });
  const [summary] = await f.service.listConfigSummaries(member, { type: 'team', teamId: 1 });
  assert.equal(summary.readonly, false);
  const [listed] = await f.team.listTeamAgentConfigs(member, 1);
  const detail = await f.team.getTeamAgentConfig(member, 1, config.id);
  for (const agent of [listed, detail]) {
    assert.equal(agent.readonly, false);
    assert.deepEqual(agent.capabilities, { canEdit: true, canDelete: true, canBind: true, canShare: false });
  }
  const target = { scope: 'team', teamId: 1, id: config.id };
  const { agent: saved } = await f.service.operateAgentConfig(member, {
    ...target, operation: 'update', expectedVersion: detail.version, name: 'Renamed', ...files,
  });
  assert.equal(saved.name, 'Renamed');
  assert.equal(saved.version, 'team:2');
  assert.equal(saved.createdBy, admin.ssoId);
  assert.equal(saved.updatedBy, member.ssoId);
  assert.deepEqual(saved.skills, files.skills);
  assert.deepEqual(f.state.changes.at(-1).slice(0, 5), ['team', config.id, 1, member.ssoId, 'update']);
  await rejectsCode(f.team.updateTeamAgentConfig(admin, 1, config.id, { expectedVersion: config.version, name: 'Stale' }), 'CONFIG_CHANGED');
  await f.team.lockTeamAgentConfig(f.transaction, member, 1, config.id);
  assert.equal((await f.team.getTeamAgentConfig(admin, 1, config.id)).agentsMd, files.agentsMd);
  await f.service.operateAgentConfig(member, { ...target, operation: 'delete', expectedVersion: saved.version });
  await rejectsCode(f.team.getTeamAgentConfig(admin, 1, config.id), 'AGENT_NOT_FOUND');
  f.state.settings.set(member.ssoId, 1);
  const created = await f.service.operateAgentConfig(member, { operation: 'create', scope: 'team', requestId: 'create', name: 'My Agent' });
  assert.equal(created.agent.createdBy, member.ssoId);
  assert.equal((await snapshot(f, await source(f, member), member)).teamId, 1);
});

test('updates recheck current membership, team ownership and archive state under lock', async () => {
  const f = fixture();
  const config = await f.team.createTeamAgentConfig(admin, 1, { requestId: 'create', name: 'Team Agent' });
  const other = await f.team.createTeamAgentConfig(admin, 2, { requestId: 'other', name: 'Other team' });
  const update = (id = config.id) => f.team.updateTeamAgentConfig(member, 1, id, { expectedVersion: config.version, name: 'Forbidden' });
  await rejectsCode(update(other.id), 'AGENT_NOT_FOUND');
  f.state.members.find((m) => m.user_id === member.email).role = 'observer';
  await rejectsCode(update(), 'TEAM_AGENT_READ_ONLY');
  f.state.members = f.state.members.filter((m) => m.user_id !== member.email);
  await rejectsCode(update(), 'TEAM_NOT_FOUND');
  f.state.members.push({ team_id: 1, user_id: member.ssoId, role: 'member' });
  f.state.teams.get(1).archived_at = timestamp;
  await rejectsCode(update(), 'TEAM_ARCHIVED');
  assert.equal(f.state.changes.length, 2);
});

test('nonmembers cannot read, observers can read but cannot write, archived admins cannot write', async () => {
  const f = fixture();
  const config = await f.team.createTeamAgentConfig(admin, 1, { operation: 'create', requestId: 'create', name: 'Team Agent' });
  await rejectsCode(f.team.getTeamAgentConfig(outsider, 1, config.id), 'TEAM_NOT_FOUND');
  await rejectsCode(f.team.listTeamAgentConfigs(outsider, 1), 'TEAM_NOT_FOUND');
  assert.equal((await f.team.getTeamAgentConfig(observer, 1, config.id)).readonly, true);
  await rejectsCode(f.team.createTeamAgentConfig(observer, 1,
    { requestId: 'observer-create', name: 'Forbidden' }), 'TEAM_AGENT_READ_ONLY');
  await rejectsCode(f.team.updateTeamAgentConfig(observer, 1, config.id,
    { expectedVersion: config.version, name: 'Forbidden' }), 'TEAM_AGENT_READ_ONLY');
  await rejectsCode(f.team.deleteTeamAgentConfig(observer, 1, config.id, { expectedVersion: config.version }), 'TEAM_AGENT_READ_ONLY');
  await rejectsCode(f.team.lockTeamAgentConfig(f.transaction, observer, 1, config.id), 'TEAM_AGENT_READ_ONLY');
  f.state.teams.get(1).archived_at = timestamp;
  await rejectsCode(f.team.deleteTeamAgentConfig(admin, 1, config.id, { expectedVersion: config.version }), 'TEAM_ARCHIVED');
  await rejectsCode(f.team.createTeamAgentConfig(admin, 1, { requestId: 'archived-create', name: 'Forbidden' }), 'TEAM_ARCHIVED');
  assert.equal(await f.team.resolveTeamAgentConfig(1, config.id), null);
  assert.equal(f.state.configs.size, 1);
});

test('email and SSO aliases are trimmed, filtered and isolated to the requested team', async () => {
  const f = fixture();
  assert.equal(await f.access.requireTeamAgentAccess({ ...admin, email: ` ${admin.email} ` }, 1, true), 'admin');
  assert.equal(await f.access.requireTeamAgentAccess({ ...admin, email: '  ' }, 2, true), 'admin');
  await rejectsCode(f.access.requireTeamAgentAccess({ ...outsider, email: ' ' }, 1), 'TEAM_NOT_FOUND');
  await rejectsCode(f.access.requireTeamAgentAccess({ ssoId: ' ', email: '', username: '' }, 1), 'TEAM_NOT_FOUND');
  const created = await f.team.createTeamAgentConfig(admin, 1, { requestId: 'team-one', name: 'Shared name' });
  const other = await f.team.createTeamAgentConfig(admin, 2, { requestId: 'team-two', name: 'Shared name' });
  assert.deepEqual((await f.team.listTeamAgentConfigs(admin, 1)).map((r) => r.id), [created.id]);
  await rejectsCode(f.team.getTeamAgentConfig(admin, 1, other.id), 'AGENT_NOT_FOUND');
});

test('changed source versions reject the snapshot and roll back its receipt', async () => {
  const f = fixture();
  const original = await source(f);
  const latest = await f.personal.updatePersonalConfig(admin, original.id, { expectedVersion: original.version, agentsMd: 'New source' });
  await rejectsCode(snapshot(f, original), 'CONFIG_CHANGED');
  assert.equal(f.state.configs.size, 0);
  assert.equal(f.state.requests.has(`${admin.ssoId}:team-snapshot`), false);
  assert.equal((await snapshot(f, latest)).agentsMd, 'New source');
});

test('team create and snapshot imports replay once and reject request parameter changes', async () => {
  const f = fixture();
  const input = { operation: 'create', requestId: 'same-create', name: 'Team Agent', ...files };
  const first = await f.team.createTeamAgentConfig(admin, 1, input);
  const replay = await f.team.createTeamAgentConfig(admin, 1, input);
  assert.equal(first.id, replay.id);
  assert.equal(f.state.configs.size, 1);
  await rejectsCode(f.team.createTeamAgentConfig(admin, 1, { ...input, name: 'Other' }), 'REQUEST_CONFLICT');
  const personal = await source(f);
  const imported = await snapshot(f, personal, admin, { name: 'Snapshot' });
  assert.equal((await snapshot(f, personal, admin, { name: 'Snapshot' })).id, imported.id);
  await rejectsCode(snapshot(f, personal, admin, { name: 'Other snapshot' }), 'REQUEST_CONFLICT');
  assert.equal(f.state.configs.size, 2);
  assert.equal(f.state.changes.filter((change) => change[0] === 'team').length, 2);
});

test('personal create and share snapshot import are idempotent and do not leak share secrets into audit', async () => {
  const f = fixture();
  const original = await source(f);
  assert.equal((await source(f)).id, original.id);
  await rejectsCode(f.personal.createPersonalConfig(admin, { requestId: 'personal-source', name: 'Changed' }), 'REQUEST_CONFLICT');
  const token = await f.personal.sharePersonalConfig(admin, original.id, { operation: 'share', expectedVersion: original.version });
  const input = { operation: 'import', requestId: 'share-snapshot', shareToken: token, mode: 'snapshot' };
  const first = await f.personal.importPersonalConfig(outsider, input);
  assert.equal((await f.personal.importPersonalConfig(outsider, input)).id, first.id);
  assert.notEqual(first.id, original.id);
  assert.equal(first.readonly, false);
  await rejectsCode(f.personal.importPersonalConfig(outsider, { ...input, mode: 'symlink' }), 'REQUEST_CONFLICT');
  assert.equal(f.state.personal.size, 2);
  assert.equal(f.state.imports.length, 0);
  assert.ok(!JSON.stringify([...f.state.requests.values(), ...f.state.changes]).includes(token));
});

test('team revision rejects stale updates and timestamp-only writes even when timestamps are identical', async () => {
  const f = fixture();
  const first = await f.team.createTeamAgentConfig(admin, 1, { requestId: 'create', name: 'Team Agent' });
  const next = await f.team.updateTeamAgentConfig(admin, 1, first.id, { expectedVersion: first.version, agentsMd: 'New instructions' });
  assert.equal(next.updatedAt, first.updatedAt);
  assert.equal(next.revision, first.revision + 1);
  await rejectsCode(f.team.updateTeamAgentConfig(admin, 1, first.id,
    { expectedVersion: first.version, agentsMd: 'Stale overwrite' }), 'CONFIG_CHANGED');
  await rejectsCode(f.team.updateTeamAgentConfig(admin, 1, first.id,
    { expectedUpdatedAt: first.updatedAt, agentsMd: 'Timestamp overwrite' }), 'CONFIG_CHANGED');
  assert.equal((await f.team.getTeamAgentConfig(admin, 1, first.id)).agentsMd, 'New instructions');
  await assert.rejects(f.team.updateTeamAgentConfig(admin, 1, first.id, { expectedVersion: next.version, agentsMd: null }), /字符串/);
});

test('deletion blocks bound Bots and succeeds after unbinding without affecting another team', async () => {
  const f = fixture();
  const config = await f.team.createTeamAgentConfig(admin, 1, { requestId: 'create', name: 'Team Agent' });
  f.state.bots.push({ id: 99, scope: 'team', agent_config_id: config.globalId });
  await rejectsCode(f.team.deleteTeamAgentConfig(admin, 1, config.id, { expectedVersion: config.version }), 'AGENT_IN_USE');
  assert.equal(f.state.configs.size, 1);
  f.state.bots.length = 0;
  await f.team.deleteTeamAgentConfig(admin, 1, config.id, { expectedVersion: config.version });
  await rejectsCode(f.team.getTeamAgentConfig(admin, 1, config.id), 'AGENT_NOT_FOUND');
});
