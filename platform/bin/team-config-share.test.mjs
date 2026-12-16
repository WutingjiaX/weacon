import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';
import jwt from 'jsonwebtoken';
function load(file, modules = {}) {
 const compiled = ts.transpileModule(fs.readFileSync(new URL('../module/' + file + '.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
 }).outputText;
 const exports = {};
 new Function('exports', 'require', compiled)(exports, (name) => modules[name] ?? {});
 return exports;
}
const { TeamError } = load('teams/errors');
const types = load('team-config-import/types');
function shareFixture() {
 let stored;
 let writes = 0;
 let failRead = false;
 const database = {
  queryOneWeaconRow: async () => {
   if (failRead) { failRead = false; throw new Error('database unavailable'); }
   return stored ? { setting_value: stored } : null;
  },
  executeWeacon: async (_sql, args) => { writes++; stored ??= args[1]; },
 };
 const instance = () => load('team-config-import/share', {
  'node:crypto': crypto, jsonwebtoken: jwt,
  '../auth/config': { sessionSecret: () => { throw new Error('must not read session secret'); } },
  '../rds': database, '../rds/schema': { ensureWeaconSchema: async () => {} },
  '../teams/errors': { TeamError }, './types': types,
 });
 return { instance, get writes() { return writes; }, failNextRead() { failRead = true; } };
}
const share = shareFixture().instance();
function fixture({ role = 'member', sourceRole = 'member', matchingScript = false } = {}) {
 const writes = [];
 const script = { id: 5, name: 'build', content: 'echo build', description: null };
 const transaction = {
  queryOne: async (_sql, args) => {
   const id = args.at(-1);
   return { id, name: `team-${id}`, archived_at: null, role: id === 2 ? role : args.includes('exporter') ? sourceRole : null };
  },
  query: async (sql, args) => {
   if (sql.includes('JOIN')) return [];
   if (sql.includes('weacon_team_scripts')) return args[0] === 1 ? [script] : matchingScript ? [{ ...script, id: 15 }] : [];
   if (sql.includes('weacon_team_repositories')) return [{ git_path: 'repo', script_config: { version: 1, scripts: [{ scriptId: 5 }] }, automation_config: { version: 1, automations: [] } }];
   if (sql.includes('weacon_requirement_templates')) return [{ name: 'template', description: null, repo_config: [] }];
   throw new Error(sql);
  },
  execute: async (sql, args) => { writes.push({ sql, args }); return { insertId: 25 }; },
 };
 const service = load('team-config-import/service', {
  '../rds': { withWeaconTransaction: async (fn) => { try { return await fn(transaction); } catch (error) { writes.length = 0; throw error; } } },
  '../rds/schema': { ensureWeaconSchema: async () => {} }, '../teams': { TeamError }, './share': share, './types': types,
 });
 return { service, writes };
}
const token = (modules) => share.signConfigShare({ sourceTeam: { id: 1, name: 'source' }, modules }, ['exporter']);
test('signed share rejects tampering, session tokens and invalid modules', async () => {
 const original = await token(['scripts']);
 assert.deepEqual((await share.verifyConfigShare(original)).modules, ['scripts']);
 const pieces = original.split('.');
 pieces[1] = Buffer.from(JSON.stringify({ sourceTeam: { id: 99 }, modules: ['repositories'] })).toString('base64url');
 await assert.rejects(() => share.verifyConfigShare(pieces.join('.')));
 await assert.rejects(() => share.verifyConfigShare(jwt.sign({ sub: 'user' }, 'test-secret')));
 assert.throws(() => jwt.verify(original, 'test-secret'));
 for (const value of [[], ['bad'], null, 'scripts']) assert.throws(() => share.parseModules(value));
});
test('nonmember can use share and reduce scope, but cannot expand or change source', async () => {
 const { service, writes } = fixture();
 const shareToken = await token(['scripts', 'repositoryTemplates']);
 const result = await service.importTeamConfig(2, 1, ['recipient'], { shareToken, modules: ['repositoryTemplates'] });
 assert.deepEqual(result, { scripts: 0, repositories: 0, repositoryTemplates: 1 });
 assert.equal(writes.length, 1);
 assert.match(writes[0].sql, /weacon_requirement_templates/);
 await assert.rejects(service.importTeamConfig(2, 1, ['recipient'], { shareToken, modules: ['repositories'] }), { code: 'CONFIG_SHARE_SCOPE' });
 await assert.rejects(service.previewTeamConfigImport(2, 3, ['recipient'], { shareToken }), { code: 'CONFIG_SHARE_SCOPE' });
 await assert.rejects(service.importTeamConfig(2, 1, ['recipient']), { code: 'NOT_TEAM_MEMBER' });
});
test('share does not bypass target write access or revoked exporter access', async () => {
 for (const options of [{ role: 'observer' }, { role: null }, { sourceRole: null }]) {
  const { service, writes } = fixture(options);
  await assert.rejects(service.importTeamConfig(2, 1, ['recipient'], { shareToken: await token(['scripts']) }));
  assert.equal(writes.length, 0);
 }
});
test('repository-only import previews missing dependencies and remaps matching target scripts', async () => {
 const options = { shareToken: await token(['repositories']), modules: ['repositories'] };
 const missing = fixture();
 const preview = await missing.service.previewTeamConfigImport(2, 1, ['recipient'], options);
 assert.equal(preview.conflicts.length, 1);
 await assert.rejects(missing.service.importTeamConfig(2, 1, ['recipient'], options), { code: 'TEAM_CONFIG_IMPORT_CONFLICT' });
 assert.equal(missing.writes.length, 0);
 const matched = fixture({ matchingScript: true });
 await matched.service.importTeamConfig(2, 1, ['recipient'], options);
 assert.equal(matched.writes.length, 1);
 assert.equal(JSON.parse(matched.writes[0].args[2]).scripts[0].scriptId, 15);
});
test('legacy all-module import remaps new script IDs and export requires write access', async () => {
 const { service, writes } = fixture();
 const result = await service.importTeamConfig(2, 1, ['exporter']);
 assert.deepEqual(result, { scripts: 1, repositories: 1, repositoryTemplates: 1 });
 assert.equal(JSON.parse(writes[1].args[2]).scripts[0].scriptId, 25);
 const exported = await service.exportTeamConfig(1, ['exporter'], ['scripts']);
 assert.equal((await share.verifyConfigShare(exported.token)).sourceTeam.id, 1);
 await assert.rejects(fixture({ sourceRole: 'observer' }).service.exportTeamConfig(1, ['exporter'], ['scripts']));
});

test('automatic key survives new instances and concurrent initialization without session configuration', async () => {
 const db = shareFixture();
 const instances = [db.instance(), db.instance()];
 const payload = { sourceTeam: { id: 1, name: 'source' }, modules: ['scripts'] };
 const tokens = await Promise.all(instances.map((item) => item.signConfigShare(payload, ['exporter'])));
 const restarted = db.instance();
 for (const value of tokens) assert.deepEqual((await restarted.verifyConfigShare(value)).modules, ['scripts']);
 const writes = db.writes;
 await restarted.signConfigShare(payload, ['exporter']);
 assert.equal(db.writes, writes);
});
test('failed key initialization can retry and independent databases reject each other', async () => {
 const db = shareFixture();
 const instance = db.instance();
 db.failNextRead();
 const payload = { sourceTeam: { id: 1, name: 'source' }, modules: ['scripts'] };
 await assert.rejects(instance.signConfigShare(payload, ['exporter']), /database unavailable/);
 const value = await instance.signConfigShare(payload, ['exporter']);
 assert.equal((await instance.verifyConfigShare(value)).sourceTeam.id, 1);
 await assert.rejects(shareFixture().instance().verifyConfigShare(value), { code: 'INVALID_CONFIG_SHARE' });
});
