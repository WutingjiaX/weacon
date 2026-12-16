import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const registry = fs.readFileSync(path.join(root, 'module/scheduled-tasks/registry.ts'), 'utf8');
const runtime = fs.readFileSync(path.join(root, 'module/scheduled-tasks/runtime.ts'), 'utf8');
const callback = fs.readFileSync(path.join(root, 'app/api/callback/route.ts'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'module/rds/migrations/013_scheduled_tasks.sql'), 'utf8');
const targetMigration = fs.readFileSync(path.join(root, 'module/rds/migrations/018_default_devbox_and_ai_agent.sql'), 'utf8');
const featureInitialization = fs.readFileSync(path.join(root, 'module/tasks/feature-chat-initialization.ts'), 'utf8');
const chatNotifier = fs.readFileSync(path.join(root, 'module/bot/chat-notifier.ts'), 'utf8');
const scheduledNotifier = fs.readFileSync(path.join(root, 'module/bot/scheduled-task-notifier.ts'), 'utf8');
const launcher = fs.readFileSync(path.join(root, 'bin/configure-server.mjs'), 'utf8');
const agentReportRoute = fs.readFileSync(path.join(root, 'app/api/agents/report/route.ts'), 'utf8');
const scheduleRoute = fs.readFileSync(path.join(root, 'app/api/scheduled-tasks/[scheduleId]/route.ts'), 'utf8');
const agentScheduleListRoute = fs.readFileSync(path.join(root, 'app/api/agents/scheduled-tasks/route.ts'), 'utf8');
const agentScheduleRoute = fs.readFileSync(path.join(root, 'app/api/agents/scheduled-tasks/[scheduleId]/route.ts'), 'utf8');
const agentScheduleContext = fs.readFileSync(path.join(root, 'module/scheduled-tasks/agent-context.ts'), 'utf8');
const scheduleView = fs.readFileSync(path.join(root, 'app/scheduled-tasks-view.tsx'), 'utf8');
const onceMigration = fs.readFileSync(path.join(root, 'module/rds/migrations/046_once_scheduled_tasks.sql'), 'utf8');

test('scheduled slots are claimed and advanced in one database transaction', () => {
  assert.match(registry, /claimScheduledRun[\s\S]*?withWeaconTransaction/);
  assert.match(registry, /FOR UPDATE/);
  assert.match(registry, /INSERT INTO weacon_scheduled_task_runs[\s\S]*?UPDATE weacon_scheduled_tasks SET next_run_at/);
  assert.match(migration, /UNIQUE KEY `uk_scheduled_task_runs_slot` \(`schedule_id`,`scheduled_for`\)/);
});

test('once schedules are consumed atomically and remain visible as completed', () => {
  assert.match(onceMigration, /`run_once_at` datetime\(3\)/);
  assert.match(onceMigration, /`once_consumed_at` datetime\(3\)/);
  assert.match(registry, /current\.frequency === 'once'[\s\S]*?SET enabled = 0, next_run_at = NULL, once_consumed_at = UTC_TIMESTAMP\(3\)/);
  assert.match(scheduleView, /label: '一次', value: 'once'/);
  assert.match(scheduleView, /<DatePicker[\s\S]*?Asia\/Shanghai/);
  assert.match(scheduleView, /once_consumed_at[\s\S]*?已触发/);
  assert.match(scheduleView, /latestOnceRun[\s\S]*?执行失败[\s\S]*?执行中/);
});

test('scheduled task history serializes timezone-free DATETIME values as UTC ISO strings', () => {
  assert.match(registry, /CONCAT\(DATE_FORMAT\(scheduled_for,[\s\S]*?'Z'\) AS scheduled_for/);
});

test('scheduled dispatch has stable ids, recovery state, and no overlapping ticks', () => {
  assert.match(migration, /`config_json` json NOT NULL/);
  assert.match(registry, /status = 'preparing'[\s\S]*?lease_expires_at/);
  assert.match(registry, /markScheduledRunDispatching[\s\S]*?status = 'dispatching'/);
  assert.match(registry, /Platform 在确认派发结果前重启/);
  assert.match(runtime, /if \(tickRunning\) return/);
  assert.match(runtime, /dispatch\.status === 504[\s\S]*?status: 'unknown'/);
});

test('scheduled dispatch injects trusted trigger identity into platform system context', () => {
  const chatContext = fs.readFileSync(path.join(root, 'module/tasks/chat-context-prompt.ts'), 'utf8');
  assert.match(runtime, /scheduledTrigger: \{[\s\S]*?polltaskId: schedule\.polltask_id[\s\S]*?schedulerTaskId: schedule\.schedule_id[\s\S]*?schedulerRunId: claim\.runId/);
  assert.match(chatContext, /<scheduled_trigger authority="platform">/);
  assert.match(chatContext, /<scheduled_trigger[\s\S]*?<provider>weacon<\/provider>/);
  assert.match(chatContext, /<polltask_id>/);
  assert.match(chatContext, /<scheduler_task_id>/);
  assert.match(chatContext, /<scheduler_run_id>/);
  assert.match(runtime, /text: schedule\.prompt/);
});

test('Pi and dsh scheduled runs reserve native session ids before dispatch', () => {
  assert.match(runtime, /schedule\.provider === 'claude-code' \|\| schedule\.provider === 'pi' \|\| schedule\.provider === 'dsh' \? randomUUID\(\) : ''/);
});

test('scheduled run history converges from chat terminal callbacks', () => {
  assert.match(callback, /settleScheduledRunByActionId/);
  assert.match(callback, /body\.type === 'chat-done' \? 'succeeded' : 'failed'/);
  assert.match(registry, /status IN \('dispatching', 'running', 'unknown'\)/);
});

test('a single self-hosted instance starts the scheduler and respects explicit overrides', () => {
  assert.ok(launcher.includes("WEACON_SCHEDULER_ENABLED ??= '1'"));
  assert.match(runtime, /state\.live\?\.id === releaseId/);
  assert.match(runtime, /WEACON_SCHEDULER_ENABLED/);
  assert.match(agentReportRoute, /startScheduledTaskRuntime\(\)/);
});

test('misfires catch up once and leave an observable scheduler heartbeat', () => {
  assert.match(registry, /const misfire = now\.getTime\(\) - cursor\.getTime\(\) > 60_000/);
  assert.match(registry, /nextScheduledRun\([\s\S]*?, now\)/);
  assert.match(migration, /`misfire` tinyint\(1\)/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS `weacon_scheduler_state`/);
  assert.match(runtime, /recordSchedulerHeartbeat/);
});

test('failed pre-dispatch runs do not expose a nonexistent chat', () => {
  assert.match(migration, /`chat_id` varchar\(64\)[\s\S]*?DEFAULT NULL/);
  assert.match(migration, /`chat_created` tinyint\(1\)/);
  assert.match(runtime, /finishScheduledRun\(claim\.runId, \{ status: 'failed', error: message, clearChat: true \}\)/);
  assert.match(callback, /notifyScheduledTaskTriggered\(body\.actionId\)/);
});

test('scheduled dispatch is bounded and invalid targets disable their schedule', () => {
  assert.match(runtime, /Array\.from\(\{ length: Math\.min\(4, queues\.length\) \}/);
  assert.match(runtime, /disableInvalidScheduledTask/);
  assert.match(registry, /SET enabled = 0, next_run_at = NULL/);
});

test('deleting a schedule preserves its execution history', () => {
  assert.match(migration, /`deleted_at` datetime\(3\) DEFAULT NULL/);
  assert.match(registry, /deleteScheduledTask[\s\S]*?SET enabled = 0, next_run_at = NULL\$\{clearInterval\}, deleted_at = UTC_TIMESTAMP\(3\)/);
  assert.doesNotMatch(registry, /DELETE FROM weacon_scheduled_tasks/);
});

test('schedule toggles update only enabled state and cannot race the save button', () => {
  assert.match(scheduleRoute, /export async function PATCH[\s\S]*?setScheduledTaskEnabled/);
  assert.match(registry, /setScheduledTaskEnabled[\s\S]*?SET enabled = \?, \$\{isInterval \? 'interval_next_run_at' : 'next_run_at'\} = \? WHERE/);
  assert.match(scheduleView, /method: 'PATCH'[\s\S]*?JSON\.stringify\(\{ enabled: nextEnabled \}\)/);
  assert.match(scheduleView, /disabled=\{saving \|\| triggering \|\| \(togglingId !== null/);
  assert.match(scheduleView, /loading=\{saving\} disabled=\{deleting \|\| triggering \|\| togglingId !== null\}/);
});

test('task-context CLI authenticates through its bound context but manages every owner schedule', () => {
  assert.match(agentScheduleContext, /authenticateBoundAgent/);
  assert.match(agentScheduleContext, /task\.agent_id !== agentId/);
  assert.match(agentScheduleListRoute, /listScheduledTasks\(context\.ownerSsoId\)/);
  assert.doesNotMatch(agentScheduleListRoute, /listScheduledTasksForContext/);
  assert.match(agentScheduleRoute, /getScheduledTask\(context\.ownerSsoId, scheduleId\)/);
  assert.doesNotMatch(agentScheduleRoute, /schedule\.agent_id === context\.agentId/);
  assert.match(agentScheduleRoute, /targetType: current\.target_type/);
  assert.match(agentScheduleRoute, /agentId: current\.agent_id/);
  assert.match(agentScheduleRoute, /requirementId: current\.requirement_id/);
  assert.match(agentScheduleRoute, /export async function PUT/);
  assert.match(agentScheduleRoute, /export async function PATCH/);
  assert.match(agentScheduleRoute, /export async function DELETE/);
});

test('scheduled task targets are exclusive and followers are team-scoped', () => {
  assert.match(targetMigration, /`target_type` varchar\(24\)[\s\S]*?`team_id`[\s\S]*?`requirement_id`/);
  assert.match(targetMigration, /`follower_sso_ids` json/);
  assert.match(scheduleView, /targetType: 'task' \| 'requirement'/);
  assert.match(scheduleView, /mode="multiple"[\s\S]*?optionRender=[\s\S]*?<Avatar[\s\S]*?labelRender=[\s\S]*?<Avatar/);
  assert.match(scheduleView, /useTeamSpace\(\)/);
  assert.match(scheduleView, /user\.user_id !== teamSpace\.user\?\.id && user\.user_id !== teamSpace\.user\?\.email/);
  assert.match(registry, /JOIN weacon_team_members tm[\s\S]*?r\.deleted_at IS NULL/);
  assert.match(registry, /SELECT user_id FROM weacon_team_members WHERE team_id = \?/);
  assert.match(registry, /setScheduledTaskEnabled[\s\S]*?validateTarget/);
});

test('requirement schedules reuse feature-chat initialization before dispatch', () => {
  assert.match(runtime, /chatKind: schedule\.target_type === 'requirement' \? 'feature-chat' : 'task-chat'/);
  assert.match(runtime, /ensureFeatureProviderSessions[\s\S]*?initializeFeatureSessions[\s\S]*?markScheduledRunChatCreated/);
  assert.match(runtime, /sessionsSystemPrompt = initializedChat \? featureSessionsPrompt/);
  assert.match(featureInitialization, /prepareFeatureChatSessions[\s\S]*?downloadChatSession[\s\S]*?publishFeatureChatSessions/);
  assert.match(featureInitialization, /status: 'ready'/);
  assert.match(runtime, /目标需求已不存在或不可访问，定时任务已自动关闭/);
});

test('scheduled followers receive completion instead of trigger notifications', () => {
  assert.match(scheduledNotifier, /getScheduledRunFollowers[\s\S]*?if \(followers\?\.length\) return/);
  assert.match(chatNotifier, /\{ id: chat\.owner_sso_id, follower: false \}/);
  assert.match(chatNotifier, /idempotencyKey: follower \? `\$\{actionId\}-\$\{recipient\}` : actionId/);
  assert.match(chatNotifier, /for \(const \{ id: recipient, follower \} of recipients\)/);
  assert.match(chatNotifier, /const replyEnabled = [^;]*!follower/);
  assert.match(chatNotifier, /card = replyEnabled \? withBotReplyForm\(content, quote\) : content/);
  assert.match(chatNotifier, /if \(replyEnabled\) \{[\s\S]*?createLarkPromptInteraction/);
});
