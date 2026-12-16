import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('team configuration import is one transaction with stable team lock ordering', () => {
  const service = read('module/team-config-import/service.ts');
  const importStart = service.indexOf('export async function importTeamConfig(');
  const importer = service.slice(importStart);

  assert.match(importer, /withWeaconTransaction/);
  assert.match(service, /\[sourceTeamId, targetTeamId\]\.sort\(\(left, right\) => left - right\)/);
  assert.match(service, /teamId === targetTeamId/);
  assert.match(service, /TEAM_CONFIG_IMPORT_READ_ONLY/);
  assert.match(service, /SAME_TEAM_CONFIG_IMPORT/);
});

test('repository configuration references are remapped to copied scripts', () => {
  const service = read('module/team-config-import/service.ts');

  assert.match(service, /scriptIdMap\.set\(script\.id, result\.insertId\)/);
  assert.match(service, /scripts: scriptConfig\.scripts\.map/);
  assert.match(service, /entry: `team-script-\$\{scriptId\}\.sh`/);
  assert.match(service, /steps: automation\.steps\.map/);
  assert.match(service, /STALE_SOURCE_TEAM_SCRIPT/);
});

test('imports fail closed on every target configuration conflict', () => {
  const service = read('module/team-config-import/service.ts');

  assert.match(service, /target\.name = source\.name/);
  assert.match(service, /target\.git_path = source\.git_path/);
  assert.match(service, /TEAM_CONFIG_IMPORT_CONFLICT/);
  assert.ok(service.indexOf('if (conflicts.length)') < service.indexOf('INSERT INTO weacon_team_scripts'));
});

test('team configuration page exposes source selection, preview and explicit copy scope', () => {
  const page = read('app/collaboration-config-view.tsx');
  const card = read('app/components/TeamConfigImportCard.tsx');
  const api = read('app/lib/teamApi.ts');

  assert.match(page, /<TeamConfigImportCard/);
  assert.match(card, /team\.id !== currentTeamId && !team\.archived_at/);
  assert.match(card, /脚本管理/);
  assert.match(card, /脚本配置/);
  assert.match(card, /仓库模板/);
  assert.match(card, /不会复制团队成员、协同系统 Prompt 或需求关联配置/);
  assert.match(api, /previewTeamConfigImport/);
  assert.match(api, /importTeamConfig/);
});
