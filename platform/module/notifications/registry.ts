import 'server-only';
import { createHash } from 'node:crypto';
import {
  executeWeacon as execute,
  queryWeaconRows as query,
  queryOneWeaconRow as queryOne,
} from '../rds';
import { ensureReliabilitySchema, localChatsSchemaAvailable } from '../rds/schema';
import { buildLocalChatDiscovery } from '../local-chats/discovery-policy.mjs';
import { providerAction, type ChatProvider } from '../tasks/providers';

export interface NotificationRow {
  id: number;
  agent_id: string | null;
  hostname: string | null;
  devbox_name: string | null;
  action_id: string | null;
  action_type: string | null;
  task_id: string | null;
  chat_id: string | null;
  task_name: string | null;
  stage: string;
  title: string;
  content: string | null;
  ok: number | null;
  read_at: string | null;
  created_at: string;
}

export interface ChatCompletionSummary {
  chatId: string;
  taskId: string;
  agentId: string;
  requirementId?: number | null;
  throughId: number;
  taskName?: string;
  taskPinned?: boolean;
  chatTitle?: string | null;
  provider?: ChatProvider;
  chatKind?: string;
}

/** Query every unread completion, independently of the bell's display limit. */
export async function listUnreadChatCompletions(ssoId: string): Promise<ChatCompletionSummary[]> {
  await ensureReliabilitySchema();
  const discovery = buildLocalChatDiscovery([ssoId], await localChatsSchemaAvailable());
  // Group before joining the labels. Keep one watermark per Chat, including children
  // that the collapsed Task tree has never loaded. No reply content is needed here.
  const rows = await query<ChatCompletionSummary>(
    `SELECT chat.chat_id AS chatId, task.task_id AS taskId, task.agent_id AS agentId,
            task.requirement_id AS requirementId, unread.throughId,
            task.name AS taskName, task.pinned_at IS NOT NULL AS taskPinned,
            chat.title AS chatTitle, chat.provider, chat.chat_kind AS chatKind
       FROM (
         SELECT n.chat_id, n.task_id, n.agent_id, n.owner_sso_id, MAX(n.id) AS throughId
           FROM weacon_notifications n
          WHERE n.owner_sso_id = ? AND n.read_at IS NULL AND n.stage = 'chat-done'
          GROUP BY n.chat_id, n.task_id, n.agent_id, n.owner_sso_id
       ) unread
       JOIN weacon_task_chats chat ON chat.chat_id = unread.chat_id AND chat.task_id = unread.task_id
         AND chat.owner_sso_id = unread.owner_sso_id
       JOIN weacon_tasks task ON task.task_id = chat.task_id AND task.agent_id = unread.agent_id
       JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      WHERE chat.chat_kind <> 'temporary-chat' AND ${discovery.sql}
      ORDER BY task.pinned_at DESC, task.created_at DESC, task.id DESC,
               chat.pinned_at DESC, COALESCE(chat.last_user_message_at, chat.created_at) DESC, chat.id DESC`,
    [ssoId, ...discovery.params],
  );
  return rows.map((row) => ({
    ...row,
    taskPinned: Boolean(row.taskPinned),
    requirementId: row.requirementId == null ? null : Number(row.requirementId),
    throughId: Number(row.throughId),
  }));
}

export async function getNotificationSnapshot(ssoId: string) {
  const [items, unreadState, chatCompletions] = await Promise.all([
    listNotifications(ssoId), unreadNotificationState(ssoId), listUnreadChatCompletions(ssoId),
  ]);
  return { items, ...unreadState, chatCompletions };
}

export async function latestUnreadChatCompletion(ssoId: string, chatId: string) {
  await ensureReliabilitySchema();
  const row = await queryOne<{ id: number; actionId: string | null; answer: string | null }>(
    `SELECT id, action_id AS actionId, content AS answer FROM weacon_notifications
      WHERE owner_sso_id = ? AND chat_id = ? AND stage = 'chat-done' AND read_at IS NULL
      ORDER BY id DESC LIMIT 1`,
    [ssoId, chatId],
  );
  return row?.actionId && row.answer ? { id: Number(row.id), actionId: row.actionId, answer: row.answer } : null;
}

/** Only acknowledge completions observed by this browser; a later turn stays unread. */
export async function markChatCompletionsRead(ssoId: string, chatId: string, throughId: number): Promise<void> {
  await ensureReliabilitySchema();
  await execute(
    `UPDATE weacon_notifications SET read_at = CURRENT_TIMESTAMP
      WHERE owner_sso_id = ? AND chat_id = ? AND stage = 'chat-done'
        AND read_at IS NULL AND id <= ?`,
    [ssoId, chatId, throughId],
  );
}

export async function getNotification(ssoId: string, id: number): Promise<NotificationRow | null> {
  await ensureReliabilitySchema();
  return queryOne<NotificationRow>(
    `SELECT n.id, n.agent_id, a.hostname, COALESCE(a.name, a.hostname) AS devbox_name,
            n.action_id, n.action_type, n.task_id, n.chat_id, t.name AS task_name,
            n.stage, n.title, n.content, n.ok, n.read_at, n.created_at
       FROM weacon_notifications n
       LEFT JOIN weacon_agents a ON a.agent_id = n.agent_id
       LEFT JOIN weacon_tasks t ON t.task_id = n.task_id
      WHERE n.id = ? AND n.owner_sso_id = ?`,
    [id, ssoId],
  );
}

export async function createCollaborationNotification(input: {
  ownerSsoId: string;
  agentId: string;
  actionId: string;
  taskId: string;
  chatId: string;
  initiator: string;
  requirement: string;
  prompt: string;
}): Promise<void> {
  await ensureReliabilitySchema();
  await execute(
    `INSERT INTO weacon_notifications
       (owner_sso_id, agent_id, action_id, action_type, task_id, chat_id, stage, title, content, ok, callback_id)
     VALUES (?, ?, ?, 'chat-collaboration', ?, ?, 'collaboration-started', ?, ?, 1, NULL)`,
    [
      input.ownerSsoId,
      input.agentId,
      input.actionId,
      input.taskId,
      input.chatId,
      `${input.initiator} 向你发起协同对话`,
      `需求：${input.requirement}\n\n${input.prompt}`.slice(0, 16_000),
    ],
  );
}

export async function createScheduledTaskTriggeredNotification(input: {
  ownerSsoId: string;
  agentId: string;
  actionId: string;
  taskId: string;
  chatId: string;
  scheduleName: string;
}): Promise<void> {
  await ensureReliabilitySchema();
  await execute(
    `INSERT INTO weacon_notifications
       (owner_sso_id, agent_id, action_id, action_type, task_id, chat_id, stage, title, content, ok, callback_id)
     SELECT ?, ?, ?, 'scheduled-task', ?, ?, 'triggered', ?, '已创建对话并开始执行', 1, NULL
      WHERE NOT EXISTS (SELECT 1 FROM weacon_notifications WHERE action_id = ? AND stage = 'triggered')`,
    [input.ownerSsoId, input.agentId, input.actionId, input.taskId, input.chatId,
      `定时任务「${input.scheduleName}」已触发`.slice(0, 255), input.actionId],
  );
}

export async function createScheduledTaskFailureNotification(input: {
  ownerSsoId: string;
  agentId: string | null;
  actionId: string;
  taskId: string | null;
  scheduleName: string;
  error: string;
}): Promise<void> {
  await ensureReliabilitySchema();
  await execute(
    `INSERT INTO weacon_notifications
       (owner_sso_id, agent_id, action_id, action_type, task_id, stage, title, content, ok, callback_id)
     SELECT ?, ?, ?, 'scheduled-task', ?, 'dispatch-failed', ?, ?, 0, NULL
      WHERE NOT EXISTS (SELECT 1 FROM weacon_notifications WHERE action_id = ? AND stage = 'dispatch-failed')`,
    [input.ownerSsoId, input.agentId, input.actionId, input.taskId,
      `定时任务「${input.scheduleName}」触发失败`.slice(0, 255), input.error.slice(0, 16_000), input.actionId],
  );
}

/** Create the bell notification paired with a chat interaction that needs an answer. */
export async function createChatAttentionNotification(input: {
  chatId: string;
  actionId: string;
  provider: ChatProvider;
  toolUseId: string;
  interactionKey?: string;
  questions: string[];
}): Promise<void> {
  await ensureReliabilitySchema();
  const requestKey = createHash('sha256')
    .update(input.interactionKey || input.toolUseId || 'ask-user')
    .digest('hex')
    .slice(0, 16);
  const stage = `interaction-request:${requestKey}`;
  const questionText = input.questions
    .map((question) => question.trim())
    .filter(Boolean)
    .join('\n\n');
  const content = (questionText ? `等待回答：${questionText}` : '等待你的回答').slice(0, 16_000);
  await execute(
    `INSERT INTO weacon_notifications
       (owner_sso_id, agent_id, action_id, action_type, task_id, chat_id,
        stage, title, content, ok, callback_id)
     SELECT tc.owner_sso_id, t.agent_id, ?, ?, tc.task_id, tc.chat_id,
            ?, CONCAT('当前 Chat「', LEFT(COALESCE(NULLIF(TRIM(tc.title), ''), '未命名会话'), 200), '」等待你的回答'), ?, NULL, NULL
       FROM weacon_task_chats tc
       JOIN weacon_tasks t ON t.task_id = tc.task_id
      WHERE tc.chat_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM weacon_notifications n
           WHERE n.action_id = ? AND n.chat_id = tc.chat_id AND n.stage = ?
        )`,
    [
      input.actionId,
      providerAction(input.provider),
      stage,
      content,
      input.chatId,
      input.actionId,
      stage,
    ],
  );
}

/** Create the bell notification paired with a completed Claude/Codex turn. */
export async function createChatCompletionNotification(input: {
  chatId: string;
  actionId: string;
  provider: ChatProvider;
  answer: string;
}): Promise<void> {
  await ensureReliabilitySchema();
  await execute(
    `INSERT INTO weacon_notifications
       (owner_sso_id, agent_id, action_id, action_type, task_id, chat_id,
        stage, title, content, ok, callback_id)
     SELECT tc.owner_sso_id, t.agent_id, ?, ?, tc.task_id, tc.chat_id,
            'chat-done', CONCAT('当前 Chat「', LEFT(COALESCE(NULLIF(TRIM(tc.title), ''), '未命名会话'), 200), '」有新回复'), ?, 1, NULL
       FROM weacon_task_chats tc
       JOIN weacon_tasks t ON t.task_id = tc.task_id
      WHERE tc.chat_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM weacon_notifications n
           WHERE n.action_id = ? AND n.chat_id = tc.chat_id AND n.stage = 'chat-done'
        )`,
    [
      input.actionId,
      providerAction(input.provider),
      input.answer.slice(0, 16_000),
      input.chatId,
      input.actionId,
    ],
  );
}

/** Create the bell notification paired with an unexpectedly failed Claude/Codex turn. */
export async function createChatFailureNotification(input: {
  chatId: string;
  actionId: string;
  provider: ChatProvider;
  error: string;
}): Promise<void> {
  await ensureReliabilitySchema();
  await execute(
    `INSERT INTO weacon_notifications
       (owner_sso_id, agent_id, action_id, action_type, task_id, chat_id,
        stage, title, content, ok, callback_id)
     SELECT tc.owner_sso_id, t.agent_id, ?, ?, tc.task_id, tc.chat_id,
            'chat-failed', CONCAT('当前 Chat「', LEFT(COALESCE(NULLIF(TRIM(tc.title), ''), '未命名会话'), 200), '」执行失败'), ?, 0, NULL
       FROM weacon_task_chats tc
       JOIN weacon_tasks t ON t.task_id = tc.task_id
      WHERE tc.chat_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM weacon_notifications n
           WHERE n.action_id = ? AND n.chat_id = tc.chat_id AND n.stage = 'chat-failed'
        )`,
    [
      input.actionId,
      providerAction(input.provider),
      input.error.slice(0, 16_000),
      input.chatId,
      input.actionId,
    ],
  );
}

/** The current user's notifications, newest first. */
export async function listNotifications(ssoId: string, limit = 30): Promise<NotificationRow[]> {
  await ensureReliabilitySchema();
  const lim = Math.min(200, Math.max(1, Math.trunc(limit) || 30));
  return query<NotificationRow>(
    `SELECT n.id, n.agent_id, a.hostname, COALESCE(a.name, a.hostname) AS devbox_name,
            n.action_id, n.action_type, n.task_id, n.chat_id, t.name AS task_name,
            n.stage, n.title, n.content, n.ok, n.read_at, n.created_at
       FROM weacon_notifications n
       LEFT JOIN weacon_agents a ON a.agent_id = n.agent_id
       LEFT JOIN weacon_tasks t ON t.task_id = n.task_id
      WHERE n.owner_sso_id = ?
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ${lim}`,
    [ssoId],
  );
}

async function unreadNotificationState(ssoId: string): Promise<{ unread: number; throughId: number }> {
  await ensureReliabilitySchema();
  const row = await queryOne<{ n: number; throughId: number | null }>(
    'SELECT COUNT(*) AS n, MAX(id) AS throughId FROM weacon_notifications WHERE owner_sso_id = ? AND read_at IS NULL',
    [ssoId],
  );
  return { unread: Number(row?.n ?? 0), throughId: Number(row?.throughId ?? 0) };
}

export async function countUnread(ssoId: string): Promise<number> {
  return (await unreadNotificationState(ssoId)).unread;
}

export async function markRead(ssoId: string, ids: number[]): Promise<void> {
  await ensureReliabilitySchema();
  const clean = ids.map((n) => Math.trunc(Number(n))).filter((n) => Number.isFinite(n) && n > 0);
  if (clean.length === 0) return;
  const placeholders = clean.map(() => '?').join(',');
  await execute(
    `UPDATE weacon_notifications SET read_at = CURRENT_TIMESTAMP
      WHERE owner_sso_id = ? AND read_at IS NULL AND id IN (${placeholders})`,
    [ssoId, ...clean],
  );
}

export async function markAllRead(ssoId: string, throughId?: number): Promise<void> {
  await ensureReliabilitySchema();
  await execute(
    `UPDATE weacon_notifications SET read_at = CURRENT_TIMESTAMP WHERE owner_sso_id = ? AND read_at IS NULL${throughId == null ? '' : ' AND id <= ?'}`,
    throughId == null ? [ssoId] : [ssoId, throughId],
  );
}
