import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const platformRoot = path.resolve(import.meta.dirname, '..');

test('app-server options cache is isolated by provider', () => {
  const source = fs.readFileSync(path.join(platformRoot, 'module/tasks/app-server.ts'), 'utf8');
  assert.match(source, /cacheKey = `\$\{chat\.provider\}:/);
});

test('TraeX composer exposes implemented commands including plan mode', () => {
  const source = fs.readFileSync(path.join(platformRoot, 'app/tasks-composer-options.ts'), 'utf8');
  const block = source.match(/TRAEX_COMPOSER_COMMANDS = \[([\s\S]*?)\] as const/)?.[1] ?? '';
  for (const command of ['model', 'plan', 'stop', 'skills', 'new']) assert.match(block, new RegExp(`name: '${command}'`));
  for (const command of ['goal', 'review']) assert.doesNotMatch(block, new RegExp(`name: '${command}'`));
  assert.match(block, /name: 'compact'/);
});

test('TraeX first-turn session id is persisted from the dispatch response', () => {
  const source = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/send/route.ts'), 'utf8');
  assert.match(source, /startedTraexSessionId/);
  assert.match(source, /chat\.provider === 'traex' && typeof dispatchResult\?\.sessionId === 'string'/);
  assert.match(source, /!chat\.session_id && startedTraexSessionId/);
  assert.match(source, /reservedClaudeSession/);
  assert.match(source, /reserveChatSession\(chatId, sessionId\)/);
});

test('TraeX queue status is forwarded every minute and rendered in the message flow', () => {
  const agent = fs.readFileSync(path.resolve(platformRoot, '../weacon-agent/src/actions/traex-chat.ts'), 'utf8');
  const panel = fs.readFileSync(path.join(platformRoot, 'app/tasks-app-server-chat-panel.tsx'), 'utf8');
  const callback = fs.readFileSync(path.join(platformRoot, 'app/api/callback/route.ts'), 'utf8');
  assert.match(agent, /event\.method === 'queue\/status'/);
  assert.match(agent, /setInterval\([\s\S]*60_000/);
  assert.match(agent, /elapsedSeconds/);
  assert.match(panel, /queueTerminalSeqs/);
  assert.match(panel, /item\.kind === 'queue-status' && item\.elapsedSeconds < 0/);
  assert.match(agent, /event\.method === 'turn\/started'\) stopQueueHeartbeat/);
  assert.match(panel, /kind: 'queue-status'/);
  assert.match(panel, /\{agentName\} 正在排队/);
  assert.match(panel, /queueIndexes\.get\(queueId\)/);
  assert.match(callback, /provider === 'traex'[\s\S]*progressEvent\?\.method === 'queue\/status'/);
});

test('Claude and TraeX turns receive persisted plan settings', () => {
  const send = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/send/route.ts'), 'utf8');
  const command = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/[chatId]/command/route.ts'), 'utf8');
  assert.match(send, /currentSettings = chatSettings\(chat\.settings_json\)/);
  assert.match(send, /settings: turnSettings/);
  assert.match(command, /\['stop', 'model', 'effort', 'plan', 'permission-mode', 'compact'\]/);
  assert.match(command, /requestedCollaborationMode = body\.args\?\.mode === 'default' \|\| body\.args\?\.mode === 'plan'/);
  assert.match(command, /collaborationMode: requestedCollaborationMode/);
});

test('app-server plan mode is scoped to the current collaborative chat', () => {
  const command = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/[chatId]/command/route.ts'), 'utf8');
  const planBranch = command.slice(
    command.indexOf("if (command === 'model' || command === 'plan')"),
    command.indexOf("if (command === 'skills')"),
  );
  assert.match(planBranch, /updateChatSettings\(chat\.owner_sso_id, chat\.chat_id, next\)/);
  assert.doesNotMatch(planBranch, /viewer_access !== 'owner'/);
});

test('Codex and TraeX composer expose a default/plan mode selector', () => {
  const panel = fs.readFileSync(path.join(platformRoot, 'app/tasks-app-server-chat-panel.tsx'), 'utf8');
  assert.match(panel, /type AppServerCollaborationMode = 'default' \| 'plan'/);
  assert.match(panel, /onClick: \(\{ key \}\) => selectCollaborationMode/);
  assert.match(panel, /APP_SERVER_COLLABORATION_MODES\.map/);
  assert.match(panel, /void runCommand\('plan', \{ mode: nextMode \}, \{ preserveInput: true \}\)/);
  assert.match(panel, /if \(!options\?\.preserveInput\) setInput\(''\)/);
  assert.match(panel, /选择 \$\{providerName\} 模式/);
  assert.match(panel, /readOnly && !externalSession && <BusinessTag[^>]*className="weacon-chat-mode">\{APP_SERVER_COLLABORATION_MODE_META\[collaborationMode\]\.label\}/);
  assert.doesNotMatch(panel, /if \(readOnly\) return;\n    if \(!cwdHydrated\) return;/);
});

test('TraeX agent-requested mode changes are persisted and reflected in the composer', () => {
  const callback = fs.readFileSync(path.join(platformRoot, 'app/api/callback/route.ts'), 'utf8');
  const registry = fs.readFileSync(path.join(platformRoot, 'module/tasks/registry.ts'), 'utf8');
  const panel = fs.readFileSync(path.join(platformRoot, 'app/tasks-app-server-chat-panel.tsx'), 'utf8');
  assert.match(callback, /body\.type === 'collaboration-mode-changed'/);
  assert.match(callback, /updateTraexChatCollaborationMode\(chatId, p\.mode\)/);
  assert.match(registry, /WHERE chat_id = \? AND provider = 'traex'/);
  assert.match(panel, /raw\.stage === 'collaboration-mode-changed'/);
});

test('TraeX composer displays the configured default model before a chat override', () => {
  const panel = fs.readFileSync(path.join(platformRoot, 'app/tasks-app-server-chat-panel.tsx'), 'utf8');
  const composer = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/[chatId]/composer/route.ts'), 'utf8');
  assert.match(composer, /defaultModel: chat\.provider === 'traex' \? options\.defaultModel/);
  assert.match(panel, /settings\.model \|\| defaultModel/);
});

test('Pi authorization copy describes its actual read-only and write-capable tool sets', () => {
  const panel = fs.readFileSync(path.join(platformRoot, 'app/tasks-app-server-chat-panel.tsx'), 'utf8');
  assert.match(panel, /providerName === 'Pi'/);
  assert.match(panel, /Pi 可以读写文件并执行 Shell 命令/);
  assert.match(panel, /Pi 仅可使用只读工具/);
});

test('task chat provider chooser exposes Pi when the DevBox reports it available', () => {
  const view = fs.readFileSync(path.join(platformRoot, 'app/tasks-view.tsx'), 'utf8');
  assert.match(view, /providerChoice\?\.available\.includes\('pi'\)/);
  assert.match(view, /createChatForProvider\(task, 'pi'\)/);
  assert.match(view, /当前 DevBox 未安装可用的 AI Agent/);
  assert.match(view, /createChatForProvider\(task, 'antigravity'\)/);
});

test('Claude permission modes are persisted per chat and do not reuse the fullAccess switch', () => {
  const command = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/chat/[chatId]/command/route.ts'), 'utf8');
  const panel = fs.readFileSync(path.join(platformRoot, 'app/tasks-claude-chat-panel.tsx'), 'utf8');
  for (const mode of ['fullAccess', 'acceptEdits', 'auto', 'manual', 'plan']) {
    assert.match(command, new RegExp(mode));
    assert.match(panel, new RegExp(mode));
  }
  assert.match(command, /updateChatSettings\(context\.chat\.owner_sso_id, context\.chat\.chat_id, next\)/);
  assert.doesNotMatch(panel, /<Switch/);
  assert.match(panel, /CLAUDE_PERMISSION_MODES\.map/);
  assert.match(panel, /if \(key !== permissionMode\) void runPermissionModeCommand/);
});

test('Claude composer sends unknown slash-prefixed text as a normal query', () => {
  const panel = fs.readFileSync(path.join(platformRoot, 'app/tasks-claude-chat-panel.tsx'), 'utf8');
  assert.doesNotMatch(panel, /不支持的 Claude 命令/);
  assert.doesNotMatch(panel, /!commands\.some\(\(command\) => command\.name === commandName\)/);
});

test('Claude stop restores only empty composer fields while app-server keeps its existing restore behavior', () => {
  const claudePanel = fs.readFileSync(path.join(platformRoot, 'app/tasks-claude-chat-panel.tsx'), 'utf8');
  assert.match(claudePanel, /latestPendingUser\?\.text \?\? latestUserMessage\?\.text \?\? ''/);
  assert.match(claudePanel, /if \(!input\.trim\(\)\) \{\s*const recovered = restoreDevboxTargetDraft\([\s\S]*setInput\(recovered\.text\)[\s\S]*setSelectedMentions\(recovered\.mentions\)/);
  assert.match(claudePanel, /if \(selectedResources\.length === 0\) \{[\s\S]*setSelectedResources/);
  assert.doesNotMatch(claudePanel, /textarea\.setSelectionRange\(recovered\.text\.length, recovered\.text\.length\)/);

  const appServerPanel = fs.readFileSync(path.join(platformRoot, 'app/tasks-app-server-chat-panel.tsx'), 'utf8');
  assert.match(appServerPanel, /const recovered = restoreDevboxTargetDraft\(latestPendingUser\?\.text \?\? latestUserMessage\?\.text \?\? ''/);
  assert.match(appServerPanel, /setInput\(recovered\.text\)/);
  assert.match(appServerPanel, /setSelectedResources\(latestPendingUser\?\.resources \?\? latestUserMessage\?\.resources \?\? \[\]\)/);
  assert.match(appServerPanel, /setSelectedMentions\(recovered\.mentions\)/);
  assert.match(appServerPanel, /textarea\.setSelectionRange\(recovered\.text\.length, recovered\.text\.length\)/);
});

test('image attachments stay available without waiting for Composer discovery', () => {
  const claudePanel = fs.readFileSync(path.join(platformRoot, 'app/tasks-claude-chat-panel.tsx'), 'utf8');
const appServerPanel = fs.readFileSync(path.join(platformRoot, 'app/tasks-app-server-chat-panel.tsx'), 'utf8');
  assert.match(claudePanel, /const supportsImages = true;/);
  assert.match(appServerPanel, /const supportsImages = providerName === 'Codex' \|\| providerName === 'TraeX' \|\| providerName === 'Pi' \|\| providerName === 'DeepSeek Harness' \|\| providerName === 'Antigravity';/);
  assert.doesNotMatch(claudePanel, /setSupportsImages/);
  assert.doesNotMatch(appServerPanel, /setSupportsImages/);
});
