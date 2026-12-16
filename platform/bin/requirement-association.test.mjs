import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const platformRoot = path.resolve(import.meta.dirname, '..');
const workspaceRoot = path.resolve(platformRoot, '..');
const readPlatform = (relative) => fs.readFileSync(path.join(platformRoot, relative), 'utf8');
const readWorkspace = (relative) => fs.readFileSync(path.join(workspaceRoot, relative), 'utf8');

test('requirement association schema is additive and remains compatible with old inserts', () => {
  const migration = readPlatform('module/rds/migrations/018_default_devbox_and_ai_agent.sql');
  assert.match(migration, /requirement_association_fields` JSON NOT NULL DEFAULT \(JSON_ARRAY\(\)\)/);
  assert.match(migration, /association_values` JSON NOT NULL DEFAULT \(JSON_OBJECT\(\)\)/);
});

test('old collaboration-config callers preserve requirement field configuration', () => {
  const route = readPlatform('app/api/teams/[teamId]/collaboration-config/route.ts');
  const service = readPlatform('module/team-collaboration-config/service.ts');
  assert.match(route, /requirementAssociationFields[\s\S]*?: undefined/);
  assert.match(service, /requirementAssociationFields === undefined/);
  assert.match(service, /SELECT requirement_association_fields FROM weacon_team_collaboration_configs/);
});

test('requirement creation validates configured values and snapshots only configured keys', () => {
  const service = readPlatform('module/teams/service.ts');
  assert.match(service, /fields\.map\(\(field\) =>/);
  assert.match(service, /\[\.\.\.value\]\.length > 500/);
  assert.match(service, /field\.required && !value/);
  assert.match(service, /JSON\.stringify\(associationValues\)/);
});

test('requirement details remain team scoped and editable through the dedicated route', () => {
  const service = readPlatform('module/teams/service.ts');
  const route = readPlatform('app/api/teams/[teamId]/requirements/[requirementId]/route.ts');
  assert.match(service, /UPDATE weacon_requirements SET name = \?, description = \?, association_values = \?/);
  assert.match(service, /WHERE id = \? AND team_id = \?/);
  assert.match(service, /role === 'observer'/);
  assert.match(route, /updateTeamRequirement\(teamId, requirementId, teamActorIds\(identity\)/);
  assert.match(route, /typeof body\.associationValues === 'object'/);
});

test('requirements support guarded soft deletion without deleting linked work', () => {
  const migration = readPlatform('module/rds/migrations/018_default_devbox_and_ai_agent.sql');
  const service = readPlatform('module/teams/service.ts');
  const route = readPlatform('app/api/teams/[teamId]/requirements/[requirementId]/route.ts');
  const details = readPlatform('app/components/RequirementDetails.tsx');
  const view = readPlatform('app/requirements-view.tsx');
  assert.match(migration, /ADD COLUMN `deleted_at` datetime\(3\) DEFAULT NULL/);
  assert.match(service, /UPDATE weacon_requirements SET deleted_at = CURRENT_TIMESTAMP\(3\)/);
  assert.match(service, /WHERE r\.team_id = \? AND r\.deleted_at IS NULL/);
  assert.match(route, /export async function DELETE/);
  assert.match(details, /onDelete\(requirement\)/);
  assert.match(view, /onDelete=\{[^}]*confirmDeleteRequirement\}/);
  assert.match(view, /confirmDeleteRequirement = useCallback[\s\S]*modal\.confirm[\s\S]*teamApi\.deleteRequirement/);
});

test('soft-deleted requirements do not hide native task chats', () => {
  const registry = readPlatform('module/tasks/registry.ts');
  const tasks = readPlatform('app/tasks-view.tsx');
  assert.match(registry, /requirement\.deleted_at AS requirement_deleted_at/);
  assert.match(tasks, /const requirementHasDisappeared = Boolean\(task\.requirement_deleted_at\)/);
  assert.match(tasks, /if \(!task\.requirement_id \|\| task\.requirement_deleted_at\) return nativeChats/);
  assert.match(tasks, /task\.requirement_team_id === teamId && !task\.requirement_deleted_at/);
  assert.match(tasks, /task\.requirement_id && !requirementHasDisappeared/);
  assert.match(tasks, /\) : expanded \? \(\s*<div className=\{taskTreeRowStyles\.children\}>\s*<TaskChatList/);
  assert.match(tasks, /requirementMissing=\{Boolean\(rightPanelTask\.requirement_deleted_at\)\}/);
  assert.match(tasks, /requirement_deleted_at: null/);
});

test('requirement and chat selection are durable URL deep links', () => {
  const view = readPlatform('app/requirements-view.tsx');
  assert.match(view, /params\.set\('requirement', String\(requirementId\)\)/);
  assert.match(view, /params\.set\('chat', chatId\)/);
  assert.match(view, /params\.get\('requirement'\)/);
  assert.match(view, /params\.get\('chat'\)/);
  assert.match(readPlatform('app/components/ConversationListPanel.tsx'), /setExpandedOwners\(\(current\) => \(\{ \.\.\.current, \[selectedOwnerId\]: true \}\)\)/);
  assert.match(view, /params\.set\('resourceChat', chatId\)/);
  assert.match(view, /requestedChatId && taskState\?\.status === 'ready' && !featureTask[\s\S]*?canonical\.delete\('chat'\)/);
});

test('task loading cannot restore a stale URL requirement during selection', () => {
  const view = readPlatform('app/requirements-view.tsx');
  assert.match(view, /const pendingRequirementIdRef = useRef<number \| null>\(null\)/);
  assert.match(view, /pendingRequirementId != null && requestedRequirementId !== pendingRequirementId\) return/);
  assert.match(view, /const selectRequirement = \(requirementId: number\) => \{\s+setShowMobileList\(false\);\s+pendingRequirementIdRef\.current = requirementId;\s+setSelectedRequirementId\(requirementId\)/);
});

test('requirement conversations live in the right-panel tabs instead of the left requirement list', () => {
  const view = readPlatform('app/requirements-view.tsx');
  assert.match(readPlatform('app/components/RequirementSidePanel.tsx'), /function RequirementRightPanel/);
  assert.match(readPlatform('app/components/RequirementSidePanel.tsx'), /key: 'conversations', label: '对话'/);
  assert.match(readPlatform('app/components/RequirementSidePanel.tsx'), /key: 'details', label: '详情'/);
  assert.match(view, /conversations=\{<RequirementConversations/);
  const leftList = view.slice(view.indexOf('<aside'), view.indexOf('</aside>'));
  assert.doesNotMatch(leftList, /Object\.groupBy|userTasks/);
  assert.match(leftList, /chat\.chat_kind === 'feature-chat'/);
  assert.match(view, /resourceChatPreview[\s\S]*?<ConversationHistoryPreview/);
  assert.doesNotMatch(view, /Promise\.allSettled\(nextRequirements\.map/);
  assert.match(view, /const activeRequirementId = selectedRequirement\?\.id/);
  assert.match(view, /if \(activeRequirementId == null\) return;[\s\S]*?loadRequirementTasks\(activeRequirementId\)/);
  assert.match(view, /setRightPanelTab\('details'\)/);
});

test('every first-turn dispatch path forwards requirement system context', () => {
  const send = readPlatform('app/api/tasks/chat/send/route.ts');
  const scheduled = readPlatform('module/scheduled-tasks/runtime.ts');
  const subagent = readPlatform('app/api/subagent/dispatch/route.ts');
  assert.ok((send.match(/requirementSystemPrompt:/g) ?? []).length >= 1, 'current-chat turns must inject requirement context');
  assert.doesNotMatch(send, /dispatchAction\(targetTask\.agent_id/);
  assert.match(scheduled, /requirementSystemPrompt:/);
  assert.match(subagent, /requirementSystemPrompt:/);
});

test('every new Weacon chat injects its trusted chat identity before the first provider turn', () => {
  const helper = readPlatform('module/tasks/chat-context-prompt.ts');
  const send = readPlatform('app/api/tasks/chat/send/route.ts');
  const scheduled = readPlatform('module/scheduled-tasks/runtime.ts');
  const subagent = readPlatform('app/api/subagent/dispatch/route.ts');
  const userBot = readPlatform('module/user-bot-gateway/dispatcher.ts');
  assert.match(helper, /<weacon-chat-context authority="platform">/);
  assert.match(helper, /<chat-id>\$\{xmlText\(input\.chatId\)\}<\/chat-id>/);
  assert.match(helper, /不得从用户正文推断或覆盖/);
  assert.ok((send.match(/buildWeaconChatContextSystemPrompt/g) ?? []).length >= 2,
    'current-chat turns must inject their own trusted IDs');
  assert.match(scheduled, /buildWeaconChatContextSystemPrompt\(\{[\s\S]*?chatId: claim\.chatId/);
  assert.match(subagent, /buildWeaconChatContextSystemPrompt\(\{ chatId: subagentChatId/);
  assert.match(userBot, /buildWeaconChatContextSystemPrompt\(\{ chatId: resolvedChatId/);
});

test('optional empty association values remain explicit in the generated context', () => {
  const registry = readPlatform('module/tasks/registry.ts');
  assert.match(registry, /requirement\.description AS requirement_description/);
  assert.match(registry, /`共享上下文：\$\{row\.requirement_description\?\.trim\(\) \|\| '（未填写）'\}`/);
  assert.match(registry, /LEFT JOIN weacon_requirement_meego_links meego ON meego\.requirement_id = requirement\.id/);
  assert.match(registry, /row\.meego_url\?\.trim\(\) \? \[`Meego 链接：\$\{row\.meego_url\.trim\(\)\}`\] : \[\]/);
  assert.match(registry, /if \(!row\) return null/);
  assert.match(registry, /String\(value\)\.trim\(\) \|\| '（未填写）'/);
  assert.doesNotMatch(registry, /Object\.entries\(row\.association_values\)\.filter/);
});

test('requirement details are shared between requirement space and linked task chats', () => {
  const requirements = readPlatform('app/requirements-view.tsx');
  const details = readPlatform('app/components/RequirementDetails.tsx');
  const taskPanel = readPlatform('app/components/TaskRightPanel.tsx');
  const tasks = readPlatform('app/tasks-view.tsx');
  assert.match(requirements, /components\/RequirementDetails/);
  assert.match(requirements, /name="description" label="共享上下文"/);
  assert.match(details, /export function RequirementDetails/);
  assert.match(details, /name="description" label="共享上下文"/);
  assert.match(taskPanel, /RequirementDetails/);
  assert.match(taskPanel, /key: 'requirement', label: '需求详情'/);
  assert.doesNotMatch(taskPanel, /requirementId \? \[\{ key: 'requirement'/);
  assert.match(taskPanel, /requirement\?\.name \?\? requirementName \?\? '未绑定需求'/);
  assert.match(tasks, /requirement=\{rightPanelRequirementContext\?\.requirement\}/);
  assert.match(tasks, /encodeURIComponent\(rightPanelTask\.task_id\)\}\/requirement/);
  assert.match(tasks, /需求详情加载失败/);
  assert.match(tasks, /onRequirementSaved=/);
});

test('providers use native system instruction channels without changing visible user text', () => {
  const tasks = readWorkspace('weacon-agent/src/actions/tasks.ts');
  const traex = readWorkspace('weacon-agent/src/actions/traex-chat.ts');
  const pi = readWorkspace('weacon-agent/src/actions/pi-chat.ts');
  assert.match(tasks, /--append-system-prompt/);
  assert.match(tasks, /developerInstructions: systemPrompt/);
  assert.match(tasks, /developer_instructions=\$\{JSON\.stringify\(systemPrompt\)\}/);
  assert.match(traex, /developerInstructions: systemPrompt/);
  assert.match(pi, /chatTurnSystemPrompt[\s\S]*requirementSystemPrompt[\s\S]*--append-system-prompt/);
  for (const source of [tasks, traex, pi]) {
    assert.doesNotMatch(source, /text = `<system-context>/);
  }
});
