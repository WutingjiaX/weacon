import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('super admin can edit one durable global User Bot system prompt', async () => {
  const [view, editor, api, route, service, migration] = await Promise.all([
    read('app/super-admin-view.tsx'),
    read('app/super-admin-user-bot-prompt.tsx'),
    read('app/lib/superAdminApi.ts'),
    read('app/api/super-admin/user-bot-system-prompt/route.ts'),
    read('module/user-bots/global-system-prompt.ts'),
    read('module/rds/migrations/025_user_agent_configs_and_bot_workflows.sql'),
  ]);
  assert.match(view, /key: 'user-bot-system-prompt'/);
  assert.match(view, /<SuperAdminUserBotPrompt \/>/);
  assert.match(editor, /Input\.TextArea/);
  assert.match(editor, /updateUserBotSystemPrompt/);
  assert.match(api, /\/api\/super-admin\/user-bot-system-prompt/);
  assert.match(route, /requireSuperAdmin\(\)/);
  assert.match(route, /if \(!systemPrompt\)[\s\S]*status: 400/);
  assert.match(route, /USER_BOT_GLOBAL_SYSTEM_PROMPT_MAX_LENGTH[\s\S]*status: 400/);
  assert.match(service, /DEFAULT_USER_BOT_GLOBAL_SYSTEM_PROMPT/);
  assert.match(service, /weacon_platform_settings/);
  assert.match(migration, /PRIMARY KEY \(`setting_key`\)/);
});

test('every new User Bot conversation injects the global prompt and Bot identity before its per-Bot prompt', async () => {
  const dispatcher = await read('module/user-bot-gateway/dispatcher.ts') + await read('module/user-bot-gateway/bot-prompt-context.ts');
  assert.match(dispatcher, /getUserBotGlobalSystemPrompt\(\)/);
  assert.match(dispatcher, /!persistedSessionId[\s\S]*Promise\.all/);
  assert.match(dispatcher, /buildUserBotIdentitySystemPrompt\(config\.appId\)/);
  assert.match(dispatcher, /<user-bot-identity>/);
  assert.doesNotMatch(dispatcher, /<user-bot-initiator>/);
  assert.match(dispatcher, /const systemPromptPrefix = \[[\s\S]*?requirementSystemPrompt,\s*globalUserBotSystemPrompt \|\| null,\s*botIdentitySystemPrompt,/);
  assert.match(dispatcher, /const systemPromptSuffix = \[\s*botSystemPrompt \|\| null,/);
  assert.match(dispatcher, /const systemPrompt = \[systemPromptPrefix, boundAgentSystemPrompt, systemPromptSuffix\]/);
  const nativeTurn = await read('module/tasks/bot-agent-chat-turn.ts');
  assert.match(nativeTurn, /\[firstTurn\.systemPromptPrefix, agentPrompt, firstTurn\.systemPromptSuffix\]/);
});
