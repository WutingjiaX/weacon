import { currentSchema } from './schema-test-contract.mjs';
import { storedTopicAutoReplyConfig } from '../module/user-bots/topic-auto-reply.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
import * as cardElements from '../module/user-bot-gateway/card-elements.ts';
import { sanitizeUserBotCardMarkdown } from '../module/user-bot-gateway/card-content.ts';
import * as responseImageContent from '../module/lark/response-image-content.ts';
import { isPlatformButtonStyle, normalizePlatformButtonStyle } from '../module/user-bots/platform-button-style.ts';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const compiled = ts.transpileModule(read('module/user-bot-gateway/cards.ts'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const exports = {};
new Function('exports', 'require', compiled)(exports, (name) => {
  if (name === 'server-only') return {};
  if (name === './card-elements') return cardElements;
  if (name === '../lark/response-image-content.ts') return responseImageContent;
  assert.equal(name, './card-content');
  return { sanitizeUserBotCardMarkdown };
});
const { buildUserBotTurnCard } = exports;

test('email mentions reach the serialized Feishu card intact and preserve source bot guards', async () => {
  const { createOutboxMentionRenderer } = await import('../module/user-bot-gateway/outbox-mentions.ts');
  const { guardBotReplyCard } = await import('../module/user-bot-gateway/bot-loop-guards.ts');
  const mention = '<at email=sample.user@example.test></at>';
  // Native email mentions do not depend on a successful member lookup.
  const content = await createOutboxMentionRenderer()(`${mention} 请评审 MR !125709`, {
    bot_id: 1, feishu_chat_id: 'oc_group', chat_type: 'group', card_kind: 'turn', card_state: 'conclusion',
  }, { im: { v1: { chatMembers: { get: async () => { throw new Error('no member access'); } } } } });
  const card = buildUserBotTurnCard({ state: 'conclusion', platformUrl: '', content });
  const delivered = JSON.parse(JSON.stringify(guardBotReplyCard(card, { sender_kind: 'user' })));
  assert.equal(delivered.body.elements[0].content, `${mention} 请评审 MR !125709`);
  const guarded = guardBotReplyCard(card, { sender_kind: 'app', sender_open_bot_id: 'ou_source' });
  assert.equal(guarded.body.elements[0].content, 'Bot 请评审 MR !125709');
});

test('long turn cards never truncate inside a native mention', () => {
  for (const mention of ['<at id=ou_member></at>', '<at email=sample.user@example.test></at>']) {
    for (let cut = 1; cut < mention.length; cut++) {
      const prefix = '字'.repeat(7900) + 'x'.repeat(200 - cut);
      const card = buildUserBotTurnCard({ state: 'conclusion', platformUrl: '',
        content: prefix + mention + '结尾'.repeat(100) });
      const content = card.body.elements[0].content;
      assert.equal(content, `${prefix}\n\n…结论较长，已截断。请进入平台查看完整内容。`);
      assert.ok(Buffer.byteLength(content) <= 24_000);
    }
    const card = buildUserBotTurnCard({ state: 'conclusion', platformUrl: '', content: mention });
    assert.equal(card.body.elements[0].content, mention);
  }
});

test('all turn states use text actions regardless of the legacy selected style', () => {
  const url = 'https://example.com/weacon/api/analytics/bot-click?push_id=abc&sig=xyz';
  for (const state of ['queued', 'processing', 'awaiting_user', 'conclusion', 'error']) {
    for (const style of [undefined, 'button', 'text']) {
      const card = buildUserBotTurnCard({ state, content: '回答', platformUrl: url, platformButtonStyle: style });
      const footer = card.body.elements.at(-1);
      assert.equal(card.body.elements.at(-2).tag, 'hr');
      const link = footer.columns[0].elements[0];
      assert.equal(link.type, 'primary_text');
      assert.equal(link.text.content, '点击进入平台');
      assert.equal(link.width, 'default');
      assert.deepEqual(link.behaviors, [{ type: 'open_url', default_url: url }]);
      const withoutUrl = buildUserBotTurnCard({ state, content: '回答', platformUrl: '', platformButtonStyle: style });
      assert.equal(withoutUrl.body.elements.some(v => v.tag === 'column_set' || v.tag === 'hr'), false);
    }
  }
});

test('legacy API style values remain valid but always normalize to text', () => {
  for (const value of [undefined, null, '', 'invalid', {}, 1, 'button', 'text']) {
    assert.equal(normalizePlatformButtonStyle(value), 'text');
  }
  assert.equal(isPlatformButtonStyle('button'), true);
  assert.equal(isPlatformButtonStyle('text'), true);
  assert.equal(isPlatformButtonStyle('invalid'), false);
  const route = read('app/api/user/bots/[botId]/worktree-config/route.ts');
  assert.match(route, /groupPlatformButtonStyle !== undefined && !isPlatformButtonStyle\(groupPlatformButtonStyle\)/);
});

test('the style selector and outbox configuration dependency have been removed', () => {
  assert.doesNotMatch(read('module/user-bot-gateway/store.ts'), /platform_button_style|ensureUserBotPlatformButtonStyleSchema/);
  assert.doesNotMatch(read('module/user-bot-gateway/runtime.ts'), /platformButtonStyle/);
  assert.doesNotMatch(read('app/components/UserBotGroupConfigCard.tsx'), /platformButtonStyle|进入平台按钮样式/);
  assert.doesNotMatch(read('app/lib/useBotConfigDrafts.ts'), /platformButtonStyle/);
});

test('runtime and release gates require the new additive migration checksum', () => {
  const { checksum, version } = currentSchema;
  assert.match(read('module/rds/migrations/052_user_bot_platform_button_style.sql'), /ADD COLUMN `group_platform_button_style`.*NOT NULL DEFAULT 'button'/);
  for (const file of ['module/rds/schema.ts', 'bin/weacon-platform.js']) {
    assert.ok(read(file).includes(`EXPECTED_CHECKSUM = '${checksum}'`));
    assert.ok(read(file).includes(`EXPECTED_VERSION = '${version}'`));
  }
});

test('group config fixes the effective style to text while preserving old API and topic settings', async () => {
  const row = {
    id: 1, scope: 'user', owner_sso_id: 'owner', app_id: 'app',
    group_reply_mode: 'update_card', group_platform_button_style: 'button',
    repository_template_id: null, worktree_welcome_text: '',
    created_at: new Date(), updated_at: new Date(),
  };
  let writes = 0;
  const modules = {
    'server-only': {},
    '../rds': {
      queryOneWeaconRow: async (sql) => sql.includes('FROM weacon_user_bots') ? row : null,
      queryWeaconRows: async () => [],
      executeWeacon: async (sql, values) => {
        if (sql.includes('SET agent_config_id = ?')) return;
        assert.match(sql, /group_platform_button_style = \?/);
        assert.equal((sql.match(/\?/g) ?? []).length, values.length);
        row.group_platform_button_style = values[7] ?? row.group_platform_button_style;
        row.topic_auto_reply_enabled = values[8] ?? row.topic_auto_reply_enabled;
        row.topic_auto_reply_scope = values[9] ?? row.topic_auto_reply_scope;
        row.topic_auto_reply_chat_ids = values[10] ?? row.topic_auto_reply_chat_ids;
        writes++;
      },
    },
    './config-access': { getEditableBotRow: async () => row, lockEditableBot: async () => row },
    './team-devboxes': {},
    '../rds/schema': { ensureUserBotPlatformButtonStyleSchema: async () => {}, ensureUserBotTopicSchema: async () => {} },
    './topic-auto-reply': { storedTopicAutoReplyConfig },
    '../auth/users': {},
    '../user-agent-configs/registry': {},
    '../agent-configs/schema': { teamAgentConfigSchemaAvailable: async () => false },
    './agent-config-bindings': groupInitializationLoader({
      'module/rds': {},
      'module/agent-configs/storage': { ensureUnifiedAgentStorage: async () => {} },
      'module/agent-configs/store': {},
      'module/agent-configs/team': {},
      'module/agent-configs/schema': {},
      'module/user-agent-configs/registry': {},
    })('module/user-bots/agent-config-bindings.ts'),
    '../tasks/providers': { isChatProvider: () => false },
    './credentials': { decryptBotSecret: () => '' },
    './lark-app': { fetchLarkAppMetadata: async () => null },
    './worktree-welcome': { parseStoredWorktreeActions: () => [] },
    './platform-button-style': { isPlatformButtonStyle, normalizePlatformButtonStyle },
    './repository-template-binding': {},
  };
  modules['../rds'].withWeaconTransaction = async (fn) => fn({ execute: modules['../rds'].executeWeacon });
  const registry = {};
  const code = ts.transpileModule(read('module/user-bots/registry.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(registry, (name) => {
    if (name === './config-access') return {};
    assert.ok(Object.hasOwn(modules, name), `unexpected dependency: ${name}`);
    return modules[name];
  });
  modules['./registry'] = registry;
  const configuration = {};
  const configCode = ts.transpileModule(read('module/user-bots/configuration.ts'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'require', configCode)(configuration, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected dependency: ${name}`);
    return modules[name];
  });
  const input = {
    actor: { ssoId: 'owner' }, botId: 1, agentId: null, provider: null,
    repositoryTemplateId: null, userAgentConfigId: null,
    allowGroupMentionsFromOthers: false, allowCrossTeamGroupMentions: false,
    groupReplyMode: 'update_card', systemPrompt: '',
  };
  assert.equal((await registry.enrich(row)).groupPlatformButtonStyle, 'text');
  assert.equal((await configuration.updateUserBotWorktreeConfig({ ...input, groupPlatformButtonStyle: 'text' })).groupPlatformButtonStyle, 'text');
  assert.equal((await configuration.updateUserBotWorktreeConfig(input)).groupPlatformButtonStyle, 'text');
  assert.equal((await configuration.updateUserBotWorktreeConfig({ ...input, groupPlatformButtonStyle: 'button' })).groupPlatformButtonStyle, 'text');
  await assert.rejects(configuration.updateUserBotWorktreeConfig({ ...input, groupPlatformButtonStyle: 'invalid' }), /进入平台按钮样式无效/);
  assert.equal(writes, 3);
  assert.equal(row.group_platform_button_style, 'text');
  const topicAutoReply = { topicAutoReplyEnabled: true, topicAutoReplyScope: 'selected', topicAutoReplyChatIds: ['oc_a', 'oc_b'] };
  const saved = await configuration.updateUserBotWorktreeConfig({ ...input, topicAutoReply });
  for (const [key, value] of Object.entries(topicAutoReply)) assert.deepEqual(saved[key], value);
  const unchanged = await configuration.updateUserBotWorktreeConfig(input);
  for (const [key, value] of Object.entries(topicAutoReply)) assert.deepEqual(unchanged[key], value);
});
