import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('task creator and physical DevBox owner share task management authority', () => {
  const access = read('module/tasks/access.ts');
  const taskRoute = read('app/api/tasks/[taskId]/route.ts');
  const chatsRoute = read('app/api/tasks/[taskId]/chats/route.ts');
  assert.match(access, /teamActorIds\(identity\)\.includes\(task\.owner_sso_id\)/);
  assert.match(access, /requireDevboxOwner\(task\.agent_id, identity\)/);
  assert.match(taskRoute, /getTaskForManager\(identity, params\.taskId\)/);
  assert.match(taskRoute, /enqueueTaskArchiveJob\(task\.owner_sso_id/);
  assert.match(taskRoute, /updateTaskName\(task\.owner_sso_id/);
  assert.match(chatsRoute, /ownerSsoId: identity\.ssoId/);
});

test('DevBox owners can operate chats without changing their durable owner', () => {
  const registry = read('module/tasks/registry.ts');
  const chatRoute = read('app/api/tasks/chat/[chatId]/route.ts');
  const resourcesRoute = read('app/api/tasks/chat/[chatId]/resources/route.ts');
  assert.match(registry, /WHEN agent\.owner_sso_id = \?\s+OR LOWER\(agent_owner\.email\) = LOWER\(viewer\.email\) THEN 'owner'/);
  assert.match(chatRoute, /getChatForOperator\(ssoId, chatId\)/);
  assert.match(chatRoute, /updateChatTitle\(chat\.owner_sso_id/);
  assert.match(resourcesRoute, /uploadChatResource\(chat\.owner_sso_id/);
});

test('task requirement rebinding stays scoped to an accessible current-team requirement', () => {
  const taskRoute = read('app/api/tasks/[taskId]/route.ts');
  const taskPanel = read('app/components/TaskRightPanel.tsx');
  const taskRegistry = read('module/tasks/registry.ts');
  assert.match(taskPanel, /requirement\.team_id !== currentTeamId/);
  assert.match(taskPanel, /requirement\?\.name \?\? requirementName \?\? '未绑定需求'/);
  assert.match(taskPanel, /\{ key: 'requirement', label: '需求详情' \}/);
  assert.match(taskPanel, /requirementFields, requirementId, requirementIsInAnotherTeam/);
  assert.match(taskPanel, /requirementMissing \? <BusinessTag type="warning" compact>需求已消失<\/BusinessTag>/);
  assert.match(taskPanel, /modal\.confirm\(\{/);
  assert.match(taskPanel, /JSON\.stringify\(\{ requirementId: null \}\)/);
  assert.match(taskRoute, /body\.requirementId === null/);
  assert.match(taskRoute, /updateTaskRequirement\(task\.owner_sso_id, params\.taskId, null\)/);
  assert.match(taskRegistry, /requirementId: number \| null/);
  assert.match(taskPanel, /JSON\.stringify\(\{ requirementId: nextRequirementId, teamId: currentTeamId \}\)/);
  assert.match(taskRoute, /task\.workspace_kind !== 'task'/);
  assert.match(taskRoute, /resolveRequirementForTask\(requirementId, teamActorIds\(identity\)\)/);
  assert.match(taskRoute, /requirement\.team_id !== teamId/);
  assert.match(taskRoute, /updateTaskRequirement\(task\.owner_sso_id, params\.taskId, requirementId\)/);
});
