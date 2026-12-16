import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

test('user Agent configs have an owner-scoped single-table representation', () => {
  const migration = read('module/rds/migrations/025_user_agent_configs_and_bot_workflows.sql');
  const registry = read('module/agent-configs/store.ts') + read('module/agent-configs/files.ts') + read('app/lib/agentAssets.ts');
  assert.match(migration, /`weacon_user_agent_configs`/);
  assert.match(migration, /`agents_md` mediumtext/);
  assert.match(migration, /`skills` json NOT NULL/);
  assert.match(migration, /UNIQUE KEY `uk_user_agent_config_name` \(`owner_sso_id`, `name`\)/);
  assert.match(registry, /row\.owner_sso_id === actor\.ssoId/);
  assert.match(read('module/agent-configs/version.ts'), /expectedUpdatedAt/);
  assert.match(registry, /total > 50 \* 1024 \* 1024/);
  assert.match(registry, /paths\.has\(segments/);
  assert.match(registry, /文件\/目录冲突/);
});

test('Agent management creates an empty config and focuses the new Agent', () => {
  const registry = read('module/agent-configs/store.ts') + read('module/agent-configs/files.ts') + read('app/lib/agentAssets.ts');
  const view = read('app/agent-configs-view.tsx');
  const nav = read('app/nav.tsx');
  assert.match(registry, /validateAgentFiles\(input\.agentsMd, input\.skills, input\.files\)/);
  assert.match(registry, /validateAgentFiles\('', \[\]\)/);
  assert.match(view, /updateSelectedId\(agentKey\(agent\)\)/);
  assert.match(view, /name="defaultProvider"[\s\S]*required: true/);
  assert.match(view, /setSelectedPath\(AGENTS_PATH\)/);
  assert.match(view, /editable=\{editing && canWrite && !selectedAgent\.readonly && !saving && !assetUploading\}/);
  assert.match(view, /BEFORE_SHELL_NAVIGATION_EVENT/);
  assert.match(view, /创建成功后将自动切换到新 Agent/);
  assert.match(view, /skillPathConflict/);
  assert.match(view, /isFormValidationError/);
  assert.match(nav, /cancelable: true/);
  assert.match(nav, /window\.dispatchEvent\(event\)/);
  assert.ok(nav.indexOf("key: 'agent-configs'") < nav.indexOf("key: 'bots'"));
});

test('Agent config API derives ownership exclusively from the authenticated session', () => {
  const collectionRoute = read('app/api/user/agent-configs/route.ts');
  const itemRoute = read('app/api/user/agent-configs/[agentId]/route.ts');
  assert.match(collectionRoute, /listUserAgentConfigs\(actor\.ssoId\)/);
  assert.match(collectionRoute, /createUserAgentConfig\(actor\.ssoId, body\.name, files\)/);
  assert.match(itemRoute, /updateUserAgentConfig\(actor\.ssoId, id/);
  assert.doesNotMatch(collectionRoute + itemRoute, /ownerSsoId\s*:\s*body/);
});

test('Agent sharing keeps symlinks on the source row and snapshots on a new owned row', () => {
  const migration = read('module/rds/migrations/025_user_agent_configs_and_bot_workflows.sql');
  const registry = read('module/agent-configs/store.ts') + read('module/agent-configs/files.ts') + read('app/lib/agentAssets.ts');
  assert.match(migration, /information_schema\.COLUMNS/);
  assert.match(migration, /information_schema\.STATISTICS/);
  assert.match(migration, /PREPARE weacon_share_column_stmt/);
  assert.match(migration, /PREPARE weacon_share_index_stmt/);
  assert.doesNotMatch(migration, /^ALTER TABLE `weacon_user_agent_configs`/m);
  assert.match(migration, /`weacon_user_agent_config_imports`/);
  assert.match(migration, /UNIQUE KEY `uk_user_agent_config_import` \(`importer_sso_id`, `agent_config_id`\)/);
  assert.match(registry, /imported\.agent_config_id = config\.id/);
  assert.match(registry, /presentConfig\(row, true/);
  assert.match(registry, /INSERT INTO weacon_agent_config_imports/);
  assert.match(registry, /INSERT INTO weacon_agent_configs/);
  assert.match(registry, /row\.owner_sso_id === actor\.ssoId/);
  assert.match(registry, /updated_at = updated_at/);
});

test('Agent sharing UI exposes links, import modes, source identity, and read-only symlinks', () => {
  const view = read('app/agent-configs-view.tsx') + read('app/components/agent-configs/useAgentConfigTransfers.tsx');
  assert.match(view, /label: '分享'/);
  assert.match(view, />导入<\/Button>/);
  assert.match(view, /label: '从个人导入'/);
  assert.match(view, /label: 'ZIP 导入'/);
  assert.match(view, /label: '软链', value: 'symlink'/);
  assert.match(view, /label: '快照复制', value: 'snapshot'/);
  assert.match(view, /来自 \$\{selectedSummary\.sourceName/);
  assert.match(view, /canEdit = selectedAgent && canWrite && !selectedAgent\.readonly/);
  assert.match(view, /navigator\.clipboard\.writeText\(shareLink\)/);
  assert.match(view, /key: 'share'.*disabled: dirty \|\| saving/);
  assert.match(view, /selectedAgent\.readonly \|\| dirty\) return/);
});

test('Agent ZIP import validates the expected tree and reuses owned config persistence', () => {
  const view = read('app/agent-configs-view.tsx');
  const collectionRoute = read('app/api/user/agent-configs/route.ts');
  const registry = read('module/agent-configs/store.ts') + read('module/agent-configs/files.ts') + read('app/lib/agentAssets.ts');
  assert.match(view, /parseAgentZip/);
  assert.match(view, /label: '导入覆盖 ZIP'/);
  assert.match(collectionRoute, /readAgentConfigBody\(request\)/);
  assert.match(registry, /validateAgentFiles\(input\.agentsMd, input\.skills, input\.files\)/);
});
