import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, admin, outsider } from './agent-config-store-test-fixture.mjs';
const create = (f) => f.registry.createUserAgentConfig(admin.ssoId, 'Original', { agentsMd: 'keep prompt', skills: [] });
test('legacy rename preserves files and increments the unified revision', async () => {
  const f = fixture(), before = await create(f);
  const renamed = await f.registry.updateUserAgentConfig(admin.ssoId, before.id, { name: ' Renamed ', expectedUpdatedAt: before.updatedAt });
  assert.equal(renamed.name, 'Renamed'); assert.equal(renamed.agentsMd, 'keep prompt');
  assert.equal(renamed.revision, before.revision + 1);
});
test('legacy file-only saves preserve the name', async () => {
  const f = fixture(), before = await create(f);
  const saved = await f.registry.updateUserAgentConfig(admin.ssoId, before.id, { agentsMd: 'new prompt', skills: [], expectedUpdatedAt: before.updatedAt });
  assert.equal(saved.name, before.name); assert.equal(saved.agentsMd, 'new prompt');
});
test('rename rejects invalid names without changing the record', async () => {
  const f = fixture(), before = await create(f);
  for (const name of ['', '  ', 'x'.repeat(65), null, 12]) await assert.rejects(f.registry.updateUserAgentConfig(admin.ssoId, before.id, { name, expectedUpdatedAt: before.updatedAt }));
  assert.equal((await f.registry.resolveVisibleUserAgentConfig(admin.ssoId, before.id)).name, before.name);
});
test('legacy rename rejects stale timestamps, other owners, missing records and duplicate names', async () => {
  const f = fixture(), before = await create(f);
  await assert.rejects(f.registry.updateUserAgentConfig(admin.ssoId, before.id, { name: 'Changed', expectedUpdatedAt: '2000-01-01T00:00:00.000Z' }), { code: 'CONFIG_CHANGED' });
  await assert.rejects(f.registry.updateUserAgentConfig(outsider.ssoId, before.id, { name: 'Changed', expectedUpdatedAt: before.updatedAt }), { code: 'AGENT_NOT_FOUND' });
  await assert.rejects(f.registry.updateUserAgentConfig(admin.ssoId, 999, { name: 'Changed', expectedUpdatedAt: before.updatedAt }), { code: 'AGENT_NOT_FOUND' });
  await assert.rejects(f.registry.createUserAgentConfig(admin.ssoId, before.name), { code: 'DUPLICATE_AGENT_NAME' });
});
