import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

test('Bot group config saves scoped Agent bindings without replacing the AI provider', () => {
  const card = read('app/components/UserBotGroupConfigCard.tsx');
  const view = read('app/bots-view.tsx') + read('app/lib/useBotList.ts');
  const registry = read('module/user-bots/configuration.ts');
  assert.match(card, /来自 \$\{config\.sourceName/);
  assert.match(card, /BotSystemPromptField disabled=\{userAgentConfigId != null \|\| teamAgentConfigId != null\}/);
  assert.match(view, /api\/teams\/\$\{teamId\}\/agent-configs/);
  assert.match(view, /worktreeForm\.getFieldsValue\(true\)/);
  assert.match(view, /userAgentConfigId: values\.userAgentConfigId \?\? null, teamAgentConfigId: values\.teamAgentConfigId \?\? null/);
  assert.match(registry, /validateBotAgentBinding/);
  assert.match(registry, /worktree_agent_config_id/);
  assert.match(registry, /worktree_provider = \?/);
});

test('Bot group dispatch separates pinned initial Agent turns from the existing Task skill projection', () => {
  const dispatcher = read('module/user-bot-gateway/dispatcher.ts');
  const nativeTurn = read('module/tasks/bot-agent-chat-turn.ts');
  const worktrees = read('module/user-bot-gateway/group-worktrees.ts');
  assert.match(dispatcher, /!persistedSessionId && groupTurn && !nativeAgentFirstTurn/);
  assert.match(dispatcher, /botAgentFirstTurn: /);
  assert.match(nativeTurn, /prepareScopedAgentFiles\(config, chat\)/);
  assert.match(dispatcher, /resolveBotAgentConfig\(config\)/);
  assert.match(dispatcher, /<bound-user-agent/);
  assert.match(dispatcher, /taskAgentRuntime: legacyGroupFirstTurn/);
  assert.match(dispatcher, /legacyBotAgentSkills\(boundAgentConfig\)/);
  assert.match(worktrees, /Bot 绑定的 Agent 配置不存在或已不可访问/);
  assert.doesNotMatch(worktrees, /taskAgentRuntime|agents_md/);
});

test('Bot Agent binding migration is retryable and schema-gated', () => {
  const migration = read('module/rds/migrations/025_user_agent_configs_and_bot_workflows.sql');
  const schema = read('module/rds/schema.ts');
  assert.match(migration, /information_schema\.COLUMNS/);
  assert.match(migration, /information_schema\.STATISTICS/);
  assert.match(migration, /worktree_agent_config_id/);
  assert.doesNotMatch(migration, /^ALTER TABLE `weacon_user_bots`/m);
  assert.match(schema, /assertAppliedMigration\('Agent 管理', '025', '758d3ddb/);
});
