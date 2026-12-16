import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const platformRoot = path.resolve(import.meta.dirname, '..');
const workspaceRoot = path.resolve(platformRoot, '..');
const readPlatform = (relative) => fs.readFileSync(path.join(platformRoot, relative), 'utf8');
const readWorkspace = (relative) => fs.readFileSync(path.join(workspaceRoot, relative), 'utf8');

test('chat origin is durable and ordinary task creation is explicitly task-chat', () => {
  const migration = readPlatform('module/rds/migrations/018_default_devbox_and_ai_agent.sql');
  const taskChats = readPlatform('app/api/tasks/[taskId]/chats/route.ts');
  const featureChats = readPlatform('app/api/teams/[teamId]/requirements/[requirementId]/chats/route.ts');
  const subagent = readPlatform('app/api/subagent/dispatch/route.ts');
  const command = readPlatform('app/api/tasks/chat/[chatId]/command/route.ts');
  assert.match(migration, /chat_kind` varchar\(32\).*DEFAULT 'task-chat'/);
  assert.match(taskChats, /chatKind: 'task-chat'/);
  assert.match(featureChats, /chatKind: 'feature-chat'/);
  assert.match(subagent, /chatKind: mainChat\.chat_kind/);
  assert.match(command, /chatKind: chat\.chat_kind/);
});

test('feature workspace creation is writable-member scoped and concurrency safe', () => {
  const route = readPlatform('app/api/teams/[teamId]/requirements/[requirementId]/chats/route.ts');
  const service = readPlatform('module/teams/service.ts');
  const registry = readPlatform('module/tasks/registry.ts');
  const migration = readPlatform('module/rds/migrations/018_default_devbox_and_ai_agent.sql');
  assert.match(route, /resolveWritableRequirementForTask/);
  assert.match(service, /resolveWritableRequirementForTask[\s\S]*role === 'observer'/);
  assert.match(route, /ensureFeatureWorkspaceTask/);
  assert.match(route, /type: 'aiagent-capabilities'/);
  assert.match(route, /providers\?\.\[provider\]\?\.available !== true/);
  assert.match(registry, /ON DUPLICATE KEY UPDATE task_id = task_id/);
  assert.match(migration, /UNIQUE KEY `uk_tasks_feature_workspace` \(`owner_sso_id`, `agent_id`, `feature_workspace_requirement_id`\)/);
});

test('feature chat cwd is fixed at its dedicated requirement directory on UI, API and Agent', () => {
  const view = readPlatform('app/requirements-view.tsx');
  const send = readPlatform('app/api/tasks/chat/send/route.ts');
  const command = readPlatform('app/api/tasks/chat/[chatId]/command/route.ts');
  const composer = readPlatform('app/api/tasks/chat/[chatId]/composer/route.ts');
  const mentions = readPlatform('app/api/tasks/chat/[chatId]/mentions/route.ts');
  const claudePanel = readPlatform('app/tasks-claude-chat-panel.tsx');
  const appServerPanel = readPlatform('app/tasks-app-server-chat-panel.tsx');
  const agent = readWorkspace('weacon-agent/src/actions/tasks.ts');
  assert.match(view, /const featureChatView[\s\S]*fixedWorkingDirectory: true/);
  assert.match(view, /createFeatureChat[\s\S]*const requestVersion = loadId\.current[\s\S]*loadId\.current !== requestVersion[\s\S]*await loadRequirementTasks[\s\S]*loadId\.current !== requestVersion/);
  assert.match(send, /featureChat \? '\.'/);
  assert.ok((command.match(/featureChat \? '\.'/g) ?? []).length >= 3);
  assert.ok((composer.match(/featureChat \? '\.'/g) ?? []).length >= 2);
  assert.match(mentions, /const cwdPath = featureChat[\s\S]*?\? '\.'/);
  assert.match(claudePanel, /fixedWorkingDirectory \? '\.' : rememberedCwdPath/);
  assert.match(appServerPanel, /fixedWorkingDirectory \? '\.' : rememberedCwdPath/);
  assert.match(agent, /'\.weacon', 'feature', featureId, 'chat'/);
});

test('feature chats live under requirements and the drawer keeps the read-only preview for non-owners', () => {
  const view = readPlatform('app/requirements-view.tsx');
  const tasks = readPlatform('app/tasks-view.tsx');
  const sidePanel = readPlatform('app/components/RequirementSidePanel.tsx');
  assert.match(view, /chat\.chat_kind === 'feature-chat'[\s\S]*selectFeatureChat\(requirement\.id/);
  assert.match(view, /chat\.chat_id === resourceChatId && isRequirementResourceChat\(chat\)/);
  assert.match(sidePanel, /chat\.chat_kind === 'task-chat' \|\| chat\.chat_kind === 'agent-chat'/);
  assert.match(tasks, /chatsForRequirement\(requirement, task\)\s*\.filter\([\s\S]*chat\.chat_kind === 'task-chat'[\s\S]*chatsByInitiator/);
  assert.match(view, /const resourceChatPreview[\s\S]*?<ConversationHistoryPreview/);
  const historyPreview = readPlatform('app/components/ConversationHistoryPreview.tsx');
  assert.match(historyPreview, /<ClaudeChatPanel[^>]+readOnly/);
  assert.match(historyPreview, /<AppServerChatPanel[^>]+readOnly/);
  assert.match(sidePanel, /<ConversationListPanel[\s\S]*?preview=\{preview\}/);
  assert.match(view, /onSelectChat=\{\(task, chatId\) => selectResourceChat/);
});

test('feature chat initialization downloads named task sessions before enabling chat', () => {
  const route = readPlatform('app/api/teams/[teamId]/requirements/[requirementId]/chats/route.ts');
  const initialization = readPlatform('module/tasks/feature-chat-initialization.ts');
  const view = readPlatform('app/requirements-view.tsx');
  const send = readPlatform('app/api/tasks/chat/send/route.ts');
  const transfer = readWorkspace('weacon-agent/src/actions/chat-session-transfer.ts');
  assert.match(route, /initializeFeatureSessions/);
  assert.match(initialization, /chat_kind === 'task-chat' && chat\.session_id/);
  assert.match(initialization, /task\.status !== 'deleting'/);
  assert.match(initialization, /const baseName = chat\.title\?\.trim\(\)/);
  assert.match(initialization, /downloadChatSession[\s\S]*materializeFeatureChatSession/);
  assert.match(initialization, /catch \(error\) \{\s*if \(!shouldSkipFeatureSessionTransferError\(error\)\) throw error;\s*\}/);
  assert.match(view, /正在初始化历史会话/);
  assert.match(send, /需求会话仍在初始化历史 sessions/);
  assert.match(send, /featureSessionsPrompt/);
  assert.match(initialization, /sessions\/\{user-name\}\/\{session-name\}\/session\.jsonl/);
  assert.match(transfer, /'\.session-snapshots', featureChatId, userName/);
  assert.match(transfer, /uniqueDirectory\(userRoot, preferredSessionName\)/);
  assert.match(transfer, /fs\.renameSync\(staging, sessions\)/);
});

test('requirement feature chats expose and render the same running state as task chats', () => {
  const view = readPlatform('app/requirements-view.tsx');
  const service = readPlatform('module/teams/service.ts');
  assert.match(service, /active_chats[\s\S]*END AS run_state[\s\S]*AS running/);
  assert.match(view, /chat\.running \? <BusinessTag type="running" compact icon=\{<LoadingOutlined spin \/>\}>运行中<\/BusinessTag>/);
  assert.match(view, /initialRunState: chat\.run_state/);
  assert.match(view, /onRunningChange: updateChatRunning/);
});

test('requirement feature chats can be deleted from an owner-only context menu', () => {
  const view = readPlatform('app/requirements-view.tsx');
  assert.match(view, /const deleteFeatureChat = useCallback[\s\S]*confirmChatTreeDeletion\(\{/);
  assert.match(view, /trigger=\{\['contextMenu'\]\}[\s\S]*label: '删除'[\s\S]*disabled: Boolean\(chat\.running\)/);
  assert.match(view, /const canManage = !readOnly && task\.owner_sso_id === teamSpace\.user\?\.id/);
  assert.match(view, /tasksByRequirementRef\.current[\s\S]*removeDeletedTaskChats\(task, deleted\)[\s\S]*setTasksByRequirement\(nextStates\)/);
  assert.match(view, /deleted\.has\(current\.chatId\)[\s\S]*setSelectedFeatureChat\(removeDeletedSelection\)/);
  assert.match(view, /\['chat', 'resourceChat'\][\s\S]*deleted\.has\(value\)\) params\.delete\(key\)/);
  assert.match(view, /refreshIds[\s\S]*loadRequirementTasks\(id, true\)/);
});

test('feature and task chats keep provider sessions in separate physical roots', () => {
  const route = readPlatform('app/api/teams/[teamId]/requirements/[requirementId]/chats/route.ts');
  const providerHomes = readWorkspace('weacon-agent/src/actions/provider-homes.ts');
  const shellResume = readPlatform('module/tasks/shellResumeCommand.mjs');
  assert.match(route, /await ensureFeatureProviderSessions/);
  assert.match(providerHomes, /'feature', featureId, 'provider-sessions'/);
  assert.match(providerHomes, /path\.join\(tasksRoot\(\), taskId, 'sessions', provider\)/);
  assert.match(providerHomes, /fs\.symlinkSync\(target, legacy, 'dir'\)/);
  assert.match(shellResume, /feature\/\$\{input\.featureId\}\/provider-sessions/);
});
