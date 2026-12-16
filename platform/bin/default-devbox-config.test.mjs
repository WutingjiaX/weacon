import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => fs.readFileSync(path.join(platformRoot, relativePath), 'utf8');

test('default DevBox and AI Agent storage stays optional for existing rows', () => {
  const migration = read('module/rds/migrations/018_default_devbox_and_ai_agent.sql');
  assert.match(migration, /default_devbox_agent_id[^;]+DEFAULT NULL/is);
  assert.match(migration, /default_ai_agent_provider[^;]+DEFAULT NULL/is);
  assert.doesNotMatch(migration, /UPDATE[^;]*(?:default_devbox_agent_id|default_ai_agent_provider)/is);
});

test('default mutations remain owner scoped and deletion clears only the matching default', () => {
  const route = read('app/api/agents/[id]/route.ts');
  const registry = read('module/agents/registry.ts');
  const settings = read('module/auth/user-settings.ts');
  assert.match(route, /ownedAgent\(params\.id, identity\.ssoId\)/);
  assert.match(route, /updateDefaultAiAgentProvider\(params\.id, identity\.ssoId, provider\)/);
  assert.match(registry, /default_ai_agent_provider = \? WHERE agent_id = \? AND owner_sso_id = \?/);
  assert.match(route, /if \(deleted\) await clearDefaultDevboxAgentId\(identity\.ssoId, params\.id\)/);
  assert.match(settings, /default_devbox_agent_id = NULL WHERE sso_id = \? AND default_devbox_agent_id = \?/);
});

test('the general user-settings API is not widened by the DevBox preference', () => {
  const route = read('app/api/agents/route.ts');
  const settings = read('module/auth/user-settings.ts');
  assert.match(route, /getDefaultDevboxAgentId\(identity\.ssoId\)/);
  assert.match(settings, /SELECT subagent_enabled, claude_auto_continue_enabled, selected_team_id FROM weacon_user_settings/);
  assert.doesNotMatch(settings.match(/export interface UserSettings \{[^}]+\}/s)?.[0] ?? '', /defaultDevbox/);
});

test('AI Agent default switching is serialized and an unavailable current default can be cleared', () => {
  const detail = read('app/components/DevboxDetail.tsx');
  assert.match(detail, /savingDefaultAiAgent !== null\s*\|\|/);
  assert.match(detail, /defaultAiAgentProvider !== row\.provider &&/);
  assert.match(detail, /defaultAiAgentProvider: provider/);
});

test('successful DevBox default changes update the picker state without waiting for polling', () => {
  const detail = read('app/components/DevboxDetail.tsx');
  const home = read('app/home-view.tsx');
  assert.match(detail, /onDefaultChanged\(nextIsDefault\)/);
  assert.match(home, /is_default: isDefault && item\.agent_id === selectedAgent\.agent_id/);
});

test('self-hosted migrations preserve existing devices without a default', () => {
  const migration = read('module/rds/migrations/018_default_devbox_and_ai_agent.sql');
  assert.match(migration, /ADD COLUMN .default_ai_agent_provider. .*DEFAULT NULL/);
  assert.match(migration, /ADD COLUMN .default_devbox_agent_id. .*DEFAULT NULL/);
});
