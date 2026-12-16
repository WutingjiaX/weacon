import 'server-only';
import { queuedTurnContext, type TurnContext } from './turn-context';
import { randomUUID } from 'node:crypto';
import { dispatchAction, getAgent } from '../agents/registry';
import { executeWeacon as execute, queryWeaconRows as query, queryOneWeaconRow as queryOne, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { chatSharingSchemaAvailable, ensureAgentRuntimeSnapshotSchema, ensureChatMessageQueueSchema } from '../rds/schema';
import { chatSettings } from './app-server';
import { withChatPreferenceLock } from './chat-preference-lock';
import { dispatchUserTurn } from './subagent-injection-control';
import { prepareLinkedChatMentions } from './linked-chat-sessions';
import { providerAction } from './providers';
import { clearMissingChatSession, getChatById, getChatForOperator, getChatRuntimeSnapshot, getTaskForChatOwner, getTaskRequirementPrompt, reserveChatSession, touchChatUserMessage, type TaskChatRow } from './registry';
import { copyAgentChatAttachments, markResourcesUsed, resolveReadyResources } from './resources';
import { prepareSubagentTurn } from './subagent-policy';
import { getClaudeAutoContinueEnabled } from '../auth/user-settings';
import { nextClaudeAutoContinueAttempt } from '../../app/lib/claudeAutoContinue.mjs';
import { queueTerminalStatus } from './chat-message-queue-state.mjs';
import { publishChatEvent } from './bus';
import { steerChatMessage, queryChatSteering, validMessageId, type SteeringResponse } from './chat-steering';
import { getChatDelivery } from './chat-delivery-ledger';
import { groupTaskTurnPermissions } from '../user-bot-gateway/group-task-permissions';
import { assertNoSelfChatMention, pruneChatMentions, type ChatMention } from '../../app/lib/chatMentions.mjs';
import { retryChatMessageInTransaction } from './chat-queue-retry';

export const CHAT_MESSAGE_QUEUE_LIMIT = 3;
export interface QueuedChatPayload {
  text: string;
  /** Server-owned dispatch semantics for newly accepted Agent mentions. */
  agentMentionDispatch?: true;
  agentWorkspaceDispatch?: true;
  agentMentionChild?: { parentChatId: string; sourceResourceIds: string[] };
  /** Only the plugin dispatch service can enqueue an uninitialized top-level Chat. */
  agentTaskDispatchId?: string;
  submittedBySsoId?: string;
  messageSource?: 'web' | 'cli';
  messageOrigin?: import('./chat-message-origin').MessageOriginReference;
  sharedContinue?: boolean;
  /** A trusted host or an authenticated owner turn submitted this CLI message. */
  cliOwnerTurn?: true;
  turnContext?: TurnContext;
  resourceIds: string[];
  mentions: Array<ChatMention & { path?: string; name?: string; referenceId?: string; devboxName?: string; taskName?: string }>;
  /** Server-owned actor for authorization of queued User references. */
  userReferenceActorSsoId?: string;
  cwdRepo?: string;
  cwdPath?: string;
  fullAccess?: boolean;
  /** Trusted producer may disable delegation for a queued collaboration turn. */
  subagentAllowed?: boolean;
  collaborationTarget?: { userId?: string } | null;
  origin?: 'user' | 'user-bot' | 'claude-auto-continue';
  /** Server snapshot when input is accepted; old queued prompts cannot undo a newer Stop. */
  subagentInjectionResumeId?: string | null;
  /** Server-owned fencing token for the current steering delivery, not the FIFO id. */
  steeringMessageId?: string;
  autoContinue?: { causeActionId: string; attempt: number };
  /** Agent proved that input was never submitted. Never accepted from a browser. */
  inputNotDelivered?: boolean;
  /** Exact server-owned grant; revocation is checked again immediately before dispatch. */
  digitalEmployeeGrant?: import('../auth/digital-employees').DigitalEmployeeGrant;
  /** Server-owned Task and target grant versions checked again at dispatch. */
  orchestratorGrant?: import('../team-digital-employees/orchestrator-access').OrchestratorChatGrant;
  /** Server-owned authorization fence for group /tasks resumes. */
  groupTaskResume?: import('../user-bot-gateway/group-tasks').GroupTaskResumeGuard;
}

export interface ChatMessageQueueRow {
  id: number;
  message_id: string;
  action_id: string;
  chat_id: string;
  task_id: string;
  owner_sso_id: string;
  prompt_text: string;
  payload_json: string | QueuedChatPayload;
  status: 'queued' | 'dispatching' | 'steering' | 'dispatch_unknown' | 'running' | 'failed' | 'succeeded' | 'cancelled';
  last_error: string | null;
  lease_expires_at: string | null;
  dispatched_at: string | null;
  completed_at: string | null;
  created_at: string;
}

/** A definite failure ends this first dispatch, as it does for dispatch_subagent. */
async function failAgentMentionChild(row: ChatMessageQueueRow, reason: string): Promise<boolean> {
  const { markSubagentRunFailed } = await import('./subagent-runs');
  return withWeaconTransaction(async tx => {
    const result = await tx.execute(
      `UPDATE weacon_chat_message_queue SET status = 'failed', completed_at = CURRENT_TIMESTAMP(3),
        lease_expires_at = NULL, last_error = ? WHERE id = ? AND status = 'dispatching'`,
      [reason, row.id],
    );
    if (!result.affectedRows) return false;
    await markSubagentRunFailed(row.chat_id, reason, tx);
    return true;
  });
}

interface RecoveredRunningChatMessage {
  id: number;
  action_id: string;
  chat_id: string;
  payload_json: string | QueuedChatPayload;
}

const ORPHANED_RUNNING_ERROR = 'Agent 已重启或不再上报该 turn，已自动清理遗留运行状态';
const RECOVERABLE_QUEUE_ENTRY = "(status <> 'failed' OR (completed_at IS NULL AND JSON_EXTRACT(payload_json, '$.agentMentionChild') IS NULL))";
function payload(row: Pick<ChatMessageQueueRow, 'payload_json'>): QueuedChatPayload {
  return typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) as QueuedChatPayload : row.payload_json;
}

export async function listChatMessageQueue(ownerSsoId: string, chatId: string): Promise<ChatMessageQueueRow[]> {
  await ensureChatMessageQueueSchema();
  // Consumed failures retain completed_at and are never offered as drafts.
  // A proven pre-spawn failure keeps it null for explicit input recovery.
  return query<ChatMessageQueueRow>(
    `SELECT * FROM weacon_chat_message_queue
      WHERE owner_sso_id = ? AND chat_id = ? AND status IN ('queued','steering','dispatch_unknown','failed')
        AND ${RECOVERABLE_QUEUE_ENTRY}
      ORDER BY id`,
    [ownerSsoId, chatId],
  );
}

export async function listTrackedChatMessageStatuses(ownerSsoId: string, chatId: string, messageIds: string[]) {
  if (!messageIds.length) return [];
  await ensureChatMessageQueueSchema();
  return query<{ id: string; actionId: string; status: ChatMessageQueueRow['status'] }>(
    `SELECT message_id AS id, action_id AS actionId, status FROM weacon_chat_message_queue
      WHERE owner_sso_id = ? AND chat_id = ? AND message_id IN (${messageIds.map(() => '?').join(', ')})`,
    [ownerSsoId, chatId, ...messageIds],
  );
}

export interface EnqueueChatMessageInput {
  ownerSsoId: string;
  chat: TaskChatRow;
  messageId: string;
  payload: QueuedChatPayload;
  actionId?: string;
}
export async function enqueueChatMessage(input: EnqueueChatMessageInput): Promise<void> {
  await ensureChatMessageQueueSchema();
  await withWeaconTransaction((transaction) => enqueueChatMessageInTransaction(transaction, input));
}

export async function enqueueChatMessageInTransaction(transaction: WeaconTransaction, input: EnqueueChatMessageInput): Promise<void> {
  if (input.payload.orchestratorGrant) {
    const { requireOrchestratorQueueReady, validateOrchestratorChatGrant } = await import('../team-digital-employees/orchestrator-access');
    // Legacy rollback takes the same source locks after closing admission.
    await transaction.queryOne(
      'SELECT team_id FROM weacon_team_digital_employee_configs WHERE team_id = ? AND slot = 0 FOR UPDATE',
      [input.payload.orchestratorGrant.source.teamId],
    );
    requireOrchestratorQueueReady();
    await validateOrchestratorChatGrant(input.payload.orchestratorGrant, input.chat.chat_id, transaction);
  }
  if (input.chat.chat_kind === 'temporary-chat') {
    await (await import('./temporary-chat-store')).lockCurrentTemporaryChat(transaction, input.chat.chat_id);
  }
  if (input.chat.chat_kind === 'local-chat') (await import('../local-chats/access')).assertManagedChat(input.chat);
  // Match the sharing toggle/drainer lock order, including retries after a toggle.
  if (input.payload.submittedBySsoId) {
    const current = await transaction.queryOne<{ allow_shared_continue?: number | boolean }>('SELECT * FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [input.chat.chat_id]);
    if (input.payload.sharedContinue && !current?.allow_shared_continue) throw new Error('分享续聊已关闭');
  }
  const existing = await transaction.queryOne<{ id: number; chat_id: string; owner_sso_id: string; action_id: string }>(
    'SELECT id, chat_id, owner_sso_id, action_id FROM weacon_chat_message_queue WHERE message_id = ? FOR UPDATE',
    [input.messageId],
  );
  if (existing && (existing.chat_id !== input.chat.chat_id || existing.owner_sso_id !== input.ownerSsoId)) throw new Error('消息 ID 已用于其他对话');
  const actionId = input.actionId ?? existing?.action_id ?? randomUUID();
  if (input.payload.submittedBySsoId) {
    // Display snapshots may change after a target rename. Replay identity is the stable reference.
    const mentions = input.payload.mentions.map(item => item.kind === 'devbox'
      ? { kind: item.kind, token: item.token, devboxId: item.devboxId, taskId: item.taskId }
      : item);
    await (await import('./chat-message-attributions')).recordMessageAttribution({
      chatId: input.chat.chat_id, messageId: input.messageId, actorSsoId: input.payload.submittedBySsoId,
      origin: input.payload.messageOrigin, source: input.payload.messageSource ?? 'web', actionId, required: input.payload.sharedContinue,
      content: { text: input.payload.text, resourceIds: input.payload.resourceIds, mentions },
    }, transaction);
  }
  if (existing) return;
  const count = await transaction.queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count FROM weacon_chat_message_queue
      WHERE chat_id = ? AND status IN ('queued','failed')
        AND ${RECOVERABLE_QUEUE_ENTRY} FOR UPDATE`,
    [input.chat.chat_id],
  );
  if (Number(count?.count ?? 0) >= CHAT_MESSAGE_QUEUE_LIMIT) throw new Error(`待发送队列最多支持 ${CHAT_MESSAGE_QUEUE_LIMIT} 条消息`);
  const userReferences = input.payload.mentions.filter((item) => item.kind === 'user');
  if (userReferences.length) {
    if (userReferences.some((item) => !item.referenceId)) throw new Error('请重新选择用户会话引用');
    await (await import('./user-session-reference-store')).markUserSessionReferencesUsed(userReferences.map((item) => item.referenceId!), input.chat.chat_id, transaction, true);
  }
  const subagentInjectionResumeId = input.payload.origin === 'claude-auto-continue' ? null
    : input.payload.subagentInjectionResumeId !== undefined ? input.payload.subagentInjectionResumeId
      : chatSettings(input.chat.settings_json).subagentInjectionPauseId ?? null;
  await transaction.execute(
    `INSERT INTO weacon_chat_message_queue
      (message_id, action_id, chat_id, task_id, owner_sso_id, prompt_text, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [input.messageId, actionId, input.chat.chat_id, input.chat.task_id, input.ownerSsoId, input.payload.text, JSON.stringify({ ...input.payload, subagentInjectionResumeId })],
  );
}

export interface ClaudeAutoContinueResult {
  scheduled: boolean;
  attempt?: number;
  reason?: 'disabled' | 'ineligible-chat' | 'limit-reached' | 'pending-user-message';
}

export async function enqueueClaudeAutoContinue(input: {
  chatId: string;
  failedActionId: string;
  settledPayload?: QueuedChatPayload | null;
}): Promise<ClaudeAutoContinueResult> {
  await ensureChatMessageQueueSchema();
  const chat = await getChatById(input.chatId);
  if (
    !chat
    || chat.chat_kind === 'temporary-chat'
    || chat.provider !== 'claude-code'
    || chat.parent_chat_id
    || !chat.session_id
  ) return { scheduled: false, reason: 'ineligible-chat' };
  if (!await getClaudeAutoContinueEnabled(chat.owner_sso_id)) {
    return { scheduled: false, reason: 'disabled' };
  }
  const attempt = nextClaudeAutoContinueAttempt(input.settledPayload);
  if (attempt === null) return { scheduled: false, reason: 'limit-reached' };
  const messageId = `auto-continue:${input.failedActionId}`;
  return withWeaconTransaction(async (transaction) => {
    const existing = await transaction.queryOne<{ id: number }>(
      'SELECT id FROM weacon_chat_message_queue WHERE message_id = ? FOR UPDATE',
      [messageId],
    );
    if (existing) return { scheduled: true, attempt };
    const pending = await transaction.query<{ action_id: string; payload_json: string | QueuedChatPayload }>(
      `SELECT action_id, payload_json FROM weacon_chat_message_queue
        WHERE chat_id = ? AND action_id <> ?
          AND status IN ('queued','dispatching','dispatch_unknown','running')
        ORDER BY id FOR UPDATE`,
      [input.chatId, input.failedActionId],
    );
    if (pending.some((row) => payload({ payload_json: row.payload_json } as ChatMessageQueueRow).origin !== 'claude-auto-continue')) {
      await transaction.execute(
        `UPDATE weacon_chat_message_queue SET status = 'cancelled'
          WHERE action_id = ? AND status = 'failed'`,
        [input.failedActionId],
      );
      return { scheduled: false, reason: 'pending-user-message' };
    }
    await transaction.execute(
      `INSERT INTO weacon_chat_message_queue
        (message_id, action_id, chat_id, task_id, owner_sso_id, prompt_text, payload_json)
       VALUES (?, ?, ?, ?, ?, '继续', ?)`,
      [
        messageId,
        randomUUID(),
        chat.chat_id,
        chat.task_id,
        chat.owner_sso_id,
        JSON.stringify({
          text: '继续',
          resourceIds: [],
          mentions: [],
          origin: 'claude-auto-continue',
          autoContinue: { causeActionId: input.failedActionId, attempt },
        } satisfies QueuedChatPayload),
      ],
    );
    await transaction.execute(
      `UPDATE weacon_chat_message_queue SET status = 'cancelled'
        WHERE action_id = ? AND status = 'failed'`,
      [input.failedActionId],
    );
    return { scheduled: true, attempt };
  });
}

export async function cancelChatMessage(ownerSsoId: string, chatId: string, messageId: string, restoreDraft = false, queuedOnly = false): Promise<boolean> {
  await ensureChatMessageQueueSchema();
  const result = await execute(
    `UPDATE weacon_chat_message_queue SET status = 'cancelled'
      WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ?
        AND (
          status IN ('queued','dispatch_unknown','failed')
          OR (? = 1 AND status = 'cancelled' AND JSON_EXTRACT(payload_json, '$.inputNotDelivered') = true)
        ) AND ${RECOVERABLE_QUEUE_ENTRY}
        AND (? = 0 OR status <> 'dispatch_unknown')
        AND (? = 0 OR status = 'queued')`,
    [ownerSsoId, chatId, messageId, restoreDraft ? 1 : 0, restoreDraft ? 1 : 0, queuedOnly ? 1 : 0],
  );
  if (result.affectedRows > 0) void drainChatMessageQueue(chatId);
  return result.affectedRows > 0;
}

/** A proven pre-dispatch validation failure; transport/storage errors are not this type. */
export class ChatQueueSteeringError extends Error {}

export async function steerQueuedChatMessage(
  ownerSsoId: string, chatId: string, queueId: string, expectedRunId?: string, viewerSsoId = ownerSsoId,
  requestedMessageId?: string,
): Promise<SteeringResponse & { payload: QueuedChatPayload }> {
  await ensureChatMessageQueueSchema();
  const row = await queryOne<ChatMessageQueueRow>(
    `SELECT * FROM weacon_chat_message_queue
      WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ?`,
    [ownerSsoId, chatId, queueId],
  );
  if (!row) throw new ChatQueueSteeringError('该队列消息不存在');
  const item = payload(row);
  if (item.orchestratorGrant) throw new ChatQueueSteeringError('Orchestrator 派单使用普通队列');
  if (item.collaborationTarget?.userId) throw new ChatQueueSteeringError('协同消息不能插入当前对话');
  if (requestedMessageId && !validMessageId(requestedMessageId)) throw new ChatQueueSteeringError('无效的交付消息 ID');
  // A retried HTTP request observes its original delivery even if that delivery
  // already removed the FIFO item. It never claims the queue again.
  if (requestedMessageId) {
    const existing = await getChatDelivery(ownerSsoId, chatId, requestedMessageId);
    if (existing) {
      if (existing.source_queue_id !== queueId) throw new ChatQueueSteeringError('交付消息 ID 不属于该队列项');
      return { ...await queryChatSteering(ownerSsoId, chatId, requestedMessageId), payload: item };
    }
  }
  if (row.status === 'steering') {
    if (requestedMessageId) return {
      ok: false, status: 409, delivery: 'rejected', messageId: requestedMessageId,
      error: '该队列消息已有插入请求正在确认，请勿重复提交', payload: item,
    };
    // Legacy clients did not send an attempt ID. Read the active receipt only.
    return { ...await queryChatSteering(ownerSsoId, chatId, item.steeringMessageId ?? queueId), payload: item };
  }
  if (row.status !== 'queued') throw new ChatQueueSteeringError('该队列消息已派发或不可插入');
  const messageId = requestedMessageId ?? randomUUID();
  // Each explicit retry after definite rejection gets its own delivery UUID;
  // the source queue UUID remains stable. The ledger claims both atomically.
  let result: SteeringResponse;
  try {
    result = await steerChatMessage({ ownerSsoId, viewerSsoId, chatId, messageId, expectedRunId,
      actorSsoId: item.submittedBySsoId, messageOrigin: item.messageOrigin, messageSource: item.messageSource, sharedContinue: item.sharedContinue,
      sourceQueueId: queueId, payload: item });
  } catch (error) {
    result = { ok: false, status: 202, delivery: 'unknown', messageId, error: error instanceof Error ? error.message : String(error) };
  }
  if (result.delivery === 'accepted' || result.delivery === 'rejected') void drainChatMessageQueue(chatId);
  return { ...result, payload: item };
}

export async function retryChatMessage(ownerSsoId: string, chatId: string, messageId: string): Promise<boolean> {
  await ensureChatMessageQueueSchema();
  const queued = await queryOne<Pick<ChatMessageQueueRow, 'payload_json'>>(
    'SELECT payload_json FROM weacon_chat_message_queue WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ?',
    [ownerSsoId, chatId, messageId]);
  const item = queued ? payload(queued) : null;
  if (item?.messageSource === 'cli' && item.submittedBySsoId) {
    await (await import('./chat-operation-requests')).assertChatQueueOperationOpen({
      actorSsoId: item.submittedBySsoId, chatId, messageId,
    });
  }
  const repaired = await (await import('./user-session-reference-queue-retry')).retryUserReferenceQueueMessage(ownerSsoId, chatId, messageId);
  if (repaired !== null) {
    if (repaired) void drainChatMessageQueue(chatId);
    return repaired;
  }
  const ok = await withWeaconTransaction((transaction) => retryChatMessageInTransaction(transaction, ownerSsoId, chatId, messageId));
  if (ok) void drainChatMessageQueue(chatId);
  return ok;
}

export async function listRecoverableChatQueueIds(): Promise<string[]> {
  await ensureChatMessageQueueSchema();
  await ensureAgentRuntimeSnapshotSchema();
  const rows = await query<{ chat_id: string }>(
    `SELECT DISTINCT queued.chat_id
       FROM weacon_chat_message_queue queued
       LEFT JOIN weacon_tasks task ON task.task_id = queued.task_id
       LEFT JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      WHERE (
        queued.status = 'dispatching'
        AND queued.lease_expires_at < CURRENT_TIMESTAMP(3)
      ) OR (
        queued.status = 'queued'
        AND (
          queued.last_error IS NULL
          OR queued.last_error NOT LIKE 'active-turn:%'
          OR agent.agent_id IS NULL
          OR (agent.runtime_report_at IS NULL OR agent.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND)
          OR NOT JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(queued.chat_id))
        )
      )`,
  );
  return rows.map((row) => row.chat_id);
}

async function cancelRunningRows(
  where: string,
  args: unknown[],
  error: string,
): Promise<RecoveredRunningChatMessage[]> {
  return withWeaconTransaction(async (transaction) => {
    const rows = await transaction.query<RecoveredRunningChatMessage>(
      `SELECT queued.id, queued.action_id, queued.chat_id, queued.payload_json
         FROM weacon_chat_message_queue queued
         JOIN weacon_tasks task ON task.task_id = queued.task_id
         JOIN weacon_agents agent ON agent.agent_id = task.agent_id
        WHERE queued.status = 'running' AND (${where})
        ORDER BY queued.id
        LIMIT 100
        FOR UPDATE`,
      args,
    );
    const recovered: RecoveredRunningChatMessage[] = [];
    for (const row of rows) {
      const result = await transaction.execute(
        `UPDATE weacon_chat_message_queue
            SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP(3),
                lease_expires_at = NULL, last_error = ?
          WHERE id = ? AND status = 'running'`,
        [error, row.id],
      );
      if (result.affectedRows > 0) recovered.push(row);
    }
    return recovered;
  });
}

async function finalizeRecoveredRunningRows(
  rows: RecoveredRunningChatMessage[],
  error: string,
): Promise<void> {
  for (const row of rows) {
    publishChatEvent({
      chatId: row.chat_id,
      actionId: row.action_id,
      createdAt: new Date().toISOString(),
      stage: 'chat-failed',
      payload: { operation: 'turn', interrupted: true, orphaned: true, error },
    });
    const recoveredPayload = typeof row.payload_json === 'string'
      ? JSON.parse(row.payload_json) as QueuedChatPayload
      : row.payload_json;
    if (recoveredPayload.origin === 'user-bot') {
      await import('../user-bot-gateway/store')
        .then(({ settleBotTurn }) => settleBotTurn(row.action_id, { error }))
        .catch(() => undefined);
    }
    void drainChatMessageQueue(row.chat_id);
  }
}

/**
 * Reconcile accepted turns whose owning Agent process is conclusively gone.
 * A newer instance_started_at is authoritative. The bounded inactive fallback
 * also repairs legacy rows/Agents that predate reliable instance metadata.
 */
export async function recoverOrphanedRunningChatMessages(): Promise<number> {
  await ensureChatMessageQueueSchema();
  await ensureAgentRuntimeSnapshotSchema();
  const rows = await cancelRunningRows(
    `(agent.instance_started_at IS NOT NULL
        AND queued.dispatched_at IS NOT NULL
        AND agent.instance_started_at > queued.dispatched_at)
      OR (queued.dispatched_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 2 MINUTE)
        AND agent.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND
        AND NOT JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(queued.chat_id)))`,
    [],
    ORPHANED_RUNNING_ERROR,
  );
  await finalizeRecoveredRunningRows(rows, ORPHANED_RUNNING_ERROR);
  return rows.length;
}

/** Repair the durable queue when a successful /stop reports no active turn. */
export async function cancelInactiveRunningChatMessage(ownerSsoId: string, chatId: string): Promise<boolean> {
  await ensureChatMessageQueueSchema();
  const error = 'Agent 已确认当前对话没有活跃 turn，已清理遗留运行状态';
  const rows = await cancelRunningRows(
    'queued.owner_sso_id = ? AND queued.chat_id = ?',
    [ownerSsoId, chatId],
    error,
  );
  await finalizeRecoveredRunningRows(rows, error);
  return rows.length > 0;
}

const KEY = Symbol.for('weacon.chat-message-queue.draining');
interface QueueDrainState { draining: Set<string>; pending: Set<string> }
type QueueGlobal = typeof globalThis & { [KEY]?: QueueDrainState };
function drainState(): QueueDrainState {
  const global = globalThis as QueueGlobal;
  global[KEY] ??= { draining: new Set(), pending: new Set() };
  return global[KEY];
}

async function claimHead(chatId: string): Promise<ChatMessageQueueRow | null> {
  return withWeaconTransaction(async (transaction) => {
    // Sharing updates/enqueues use chat -> queue lock order as well.
    const lockedChat = await transaction.queryOne<{ allow_shared_continue?: number | boolean }>('SELECT * FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [chatId]);
    await transaction.execute(
      `UPDATE weacon_chat_message_queue SET status = 'queued', lease_expires_at = NULL
        WHERE chat_id = ? AND status = 'dispatching' AND lease_expires_at < CURRENT_TIMESTAMP(3)`,
      [chatId],
    );
    const active = await transaction.queryOne<ChatMessageQueueRow>(
      `SELECT * FROM weacon_chat_message_queue
        WHERE chat_id = ? AND status IN ('dispatching','steering','dispatch_unknown','running','failed')
          AND ${RECOVERABLE_QUEUE_ENTRY} ORDER BY id LIMIT 1 FOR UPDATE`,
      [chatId],
    );
    if (active) return null;
    const row = await transaction.queryOne<ChatMessageQueueRow>(
      `SELECT * FROM weacon_chat_message_queue
        WHERE chat_id = ? AND status = 'queued' ORDER BY id LIMIT 1 FOR UPDATE`,
      [chatId],
    );
    if (!row) return null;
    const queuedPayload = payload(row);
    if (queuedPayload.sharedContinue) {
      if (!lockedChat?.allow_shared_continue) {
        await transaction.execute("UPDATE weacon_chat_message_queue SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP(3), last_error = '分享续聊已关闭' WHERE id = ?", [row.id]);
        return null;
      }
    }
    // Older Platform builds may have rotated the action without updating attribution.
    // The locked queue row identifies the redispatch of the same accepted web message.
    if (lockedChat && queuedPayload.messageSource === 'web' && queuedPayload.submittedBySsoId
      && row.last_error?.startsWith('active-turn:') && await chatSharingSchemaAvailable(transaction)) {
      await transaction.execute(
        `UPDATE weacon_chat_message_attributions SET action_id = ?
          WHERE chat_id = ? AND message_id = ? AND actor_sso_id = ? AND source = 'web' AND action_id <> ?`,
        [row.action_id, row.chat_id, row.message_id, queuedPayload.submittedBySsoId, row.action_id],
      );
    }
    await transaction.execute(
      `UPDATE weacon_chat_message_queue
          SET status = 'dispatching', attempt_count = attempt_count + 1, completed_at = NULL,
              payload_json = JSON_REMOVE(payload_json, '$.inputNotDelivered'),
              lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 MINUTE)
        WHERE id = ? AND status = 'queued'`,
      [row.id],
    );
    return row;
  });
}

export async function drainChatMessageQueue(chatId: string): Promise<void> {
  if (!await ensureChatMessageQueueSchema().then(() => true).catch(() => false)) return;
  const state = drainState();
  if (state.draining.has(chatId)) {
    state.pending.add(chatId);
    return;
  }
  state.draining.add(chatId);
  try {
    const row = await claimHead(chatId);
    if (!row) return;
    const claimedPayload = payload(row);
    if (claimedPayload.orchestratorGrant) {
      const { validateOrchestratorChatGrant, OrchestratorAccessError } = await import('../team-digital-employees/orchestrator-access');
      try { await validateOrchestratorChatGrant(claimedPayload.orchestratorGrant, chatId); }
      catch (error) {
        if (!(error instanceof OrchestratorAccessError) || error.status === 503) throw error;
        await execute(
          "UPDATE weacon_chat_message_queue SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP(3), lease_expires_at = NULL, last_error = ? WHERE id = ? AND status = 'dispatching'",
          [error.message, row.id],
        );
        state.pending.add(chatId);
        return;
      }
    }
    const child = claimedPayload.agentMentionChild;
    const pluginFirstTurn = claimedPayload.agentTaskDispatchId;
    const chat = await getChatById(chatId).catch(() => null);
    const task = chat ? await getTaskForChatOwner(chat.owner_sso_id, chat.task_id).catch(() => null) : null;
    const agent = task ? await getAgent(task.agent_id).catch(() => null) : null;
    if (!chat || !task || task.archived_at || !agent || (!chat.session_id && !claimedPayload.agentMentionDispatch && !child && !pluginFirstTurn)) {
      const error = '对话尚未初始化或 Agent 不可用';
      if (child) {
        await failAgentMentionChild(row, error);
        return;
      }
      const failedStatus = claimedPayload.origin === 'user-bot' ? 'cancelled' : 'failed';
      await execute("UPDATE weacon_chat_message_queue SET status = ?, lease_expires_at = NULL, last_error = ? WHERE id = ?", [failedStatus, error, row.id]);
      if (claimedPayload.origin === 'user-bot') {
        await import('../user-bot-gateway/store').then(({ settleBotTurn }) => settleBotTurn(row.action_id, { error }));
        state.pending.add(chatId);
      }
      return;
    }
    if (
      claimedPayload.origin === 'claude-auto-continue'
      && (
        chat.provider !== 'claude-code'
        || Boolean(chat.parent_chat_id)
        || !await getClaudeAutoContinueEnabled(chat.owner_sso_id)
      )
    ) {
      await execute("UPDATE weacon_chat_message_queue SET status = 'cancelled', lease_expires_at = NULL WHERE id = ?", [row.id]);
      state.pending.add(chatId);
      return;
    }
    if (claimedPayload.agentMentionDispatch) {
      if ((await getChatRuntimeSnapshot(chatId)).running) {
        await execute(
          "UPDATE weacon_chat_message_queue SET status = 'queued', lease_expires_at = NULL, last_error = 'active-turn:主对话执行中' WHERE id = ? AND status = 'dispatching'",
          [row.id],
        );
        return;
      }
      try {
        if ((claimedPayload.mentions ?? []).some(mention => mention?.kind === 'devbox')) throw new Error('DevBox 和 Agent 引用请分开发送');
        const actorId = claimedPayload.submittedBySsoId;
        const user = actorId ? await (await import('../auth/users')).getUserBySsoId(actorId) : null;
        if (!actorId || !user || !await getChatForOperator(actorId, chatId, { allowSharedContinue: claimedPayload.sharedContinue })) {
          throw new Error('已无权发送该 Agent 引用');
        }
        const mentionInput = {
          actor: { ssoId: user.sso_id, email: user.email ?? '', username: user.username ?? '' },
          task, chat, selectedTeam: false, messageId: row.message_id, text: claimedPayload.text,
          mentions: pruneChatMentions(claimedPayload.text, claimedPayload.mentions ?? []), resourceIds: claimedPayload.resourceIds,
          sharedContinue: claimedPayload.sharedContinue, cwdRepo: claimedPayload.cwdRepo, cwdPath: claimedPayload.cwdPath,
          fullAccess: claimedPayload.fullAccess, observedPauseId: claimedPayload.subagentInjectionResumeId,
        };
        if (claimedPayload.agentWorkspaceDispatch) await (await import('./agent-workspace-mention')).dispatchWebAgentWorkspace(mentionInput);
        else await (await import('./agent-chat-dispatch')).dispatchAgentMentionMessage(mentionInput);
        await settleChatMessage(row.action_id, true);
        await touchChatUserMessage(chatId);
        state.pending.add(chatId);
      } catch (error) {
        await execute(
          "UPDATE weacon_chat_message_queue SET status = 'failed', lease_expires_at = NULL, last_error = ? WHERE id = ? AND status = 'dispatching'",
          [error instanceof Error ? error.message : String(error), row.id],
        );
      }
      return;
    }
    const prepared = await (async () => {
      const item = claimedPayload;
      let webSource;
      if (pluginFirstTurn) {
        if (task.worktree_status !== 'ready' || ['deleting', 'delete_failed'].includes(task.status) || chat.chat_kind !== 'agent-chat' || chat.parent_chat_id
          || (await import('./setup-readiness')).blockingSetupFailure(task)) throw new Error('Agent 首轮工作区尚未就绪');
        const workspaceDispatch = await import('./agent-task-dispatch');
        await workspaceDispatch.validateAgentTaskFirstTurn(pluginFirstTurn, chatId, row.message_id);
        if (item.messageSource === 'web') {
          webSource = await workspaceDispatch.readWebDispatchSource(pluginFirstTurn, chatId);
          if (!webSource) throw new Error('网页 Agent 派发来源已失效');
          if (webSource.resourceIds.length) {
            if (!item.submittedBySsoId || !await getChatForOperator(item.submittedBySsoId, webSource.chatId, { allowSharedContinue: webSource.sharedContinue })) {
              throw new Error('Agent 派发者已无权读取来源附件');
            }
            await workspaceDispatch.requireWebDispatchSource(webSource);
          }
        }
      }
      if (item.digitalEmployeeGrant) await (await import('../user-bot-gateway/digital-employees')).validateDigitalEmployeeMessage(row.message_id, item.digitalEmployeeGrant);
      if (item.groupTaskResume) {
        const { validateGroupTaskResume } = await import('../user-bot-gateway/group-tasks');
        await validateGroupTaskResume(chat, task, item.groupTaskResume);
      }
      if (item.collaborationTarget?.userId) throw new Error('旧协同队列消息无法自动迁移，请删除后重新发起协同');
      if (child && (!item.submittedBySsoId || !await getChatForOperator(item.submittedBySsoId, child.parentChatId, { allowSharedContinue: true }))) {
        throw new Error('Agent 派发者已无权访问主对话');
      }
      const resources = child
        ? await copyAgentChatAttachments(chat.owner_sso_id, child.parentChatId, chatId, child.sourceResourceIds)
        : webSource?.resourceIds.length ? await copyAgentChatAttachments(webSource.ownerSsoId, webSource.chatId, chatId, webSource.resourceIds,
          { ownerSsoId: chat.owner_sso_id, agentId: task.agent_id, taskId: task.task_id })
        : await resolveReadyResources(chat.owner_sso_id, chatId, item.resourceIds ?? []);
      const settings = chatSettings(chat.settings_json);
      const rawMentions = pruneChatMentions(item.text, item.mentions ?? []);
      assertNoSelfChatMention(item.text, rawMentions, chatId);
      const chatMentionIds = [...new Set(rawMentions
        .filter((mention) => mention.kind === 'chat')
        .map((mention) => String(mention.chatId ?? '').trim())
        .filter(Boolean))];
      const resolvedChatMentions = chatMentionIds.length ? await prepareLinkedChatMentions({
        viewerSsoId: child ? item.submittedBySsoId! : chat.owner_sso_id, sourceChatId: chatId, sourceTask: task, targetChatIds: chatMentionIds,
      }) : [];
      const mentions = [
        ...rawMentions.filter((mention) => (mention.kind === 'file' || mention.kind === 'skill') && (!mention.token || item.text.includes(mention.token))),
        ...resolvedChatMentions,
        ...(rawMentions.some((mention) => mention.kind === 'user') ? await (await import('./user-session-references')).resolveUserSessionReferences({
          actorSsoId: item.userReferenceActorSsoId ?? chat.owner_sso_id, chatId, mentions: rawMentions,
        }) : []),
      ];
      const agentService = rawMentions.some((mention) => mention.kind === 'agent')
        ? await import('./chat-agent-mentions') : null;
      let agents: Awaited<ReturnType<NonNullable<typeof agentService>['resolveChatAgentMentions']>> | null = null;
      if (agentService) {
        // Use the authenticated submitter, including for shared conversations. Never fall back to the Chat owner.
        const actor = item.submittedBySsoId ? await (await import('../auth/users')).getUserBySsoId(item.submittedBySsoId) : null;
        if (!actor) throw new Error('Agent 引用缺少发送者身份，请重新发送');
        agents = await agentService.resolveChatAgentMentions({ ssoId: actor.sso_id, email: actor.email ?? '', username: actor.username ?? '' }, rawMentions, false, task.task_id);
        mentions.push(...agents.mentions);
      }
      const turnText = agentService ? agentService.agentMentionTurnText(item.text, agents?.systemPrompt ?? '', true, agents?.mentions) : item.text;
      const subagentEnabled = chat.provider !== 'antigravity' && await prepareSubagentTurn(chat, item.subagentAllowed === false);
      return { item, resources, settings, mentions, subagentEnabled, turnText, agents };
    })().catch(async (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof Error && 'code' in error && error.code === 'USER_REFERENCES_PREPARING') {
        await execute("UPDATE weacon_chat_message_queue SET status = 'queued', lease_expires_at = NULL, last_error = ? WHERE id = ?", [message, row.id]);
        return null;
      }
      if (child) {
        await failAgentMentionChild(row, message);
        return null;
      }
      const failedStatus = claimedPayload.origin === 'user-bot' ? 'cancelled' : 'failed';
      const preparationError = error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('USER_REFERENCES_');
      await execute("UPDATE weacon_chat_message_queue SET status = ?, lease_expires_at = NULL, last_error = ? WHERE id = ?", [failedStatus, preparationError ? `user-references:${message}` : message, row.id]);
      if (claimedPayload.origin === 'user-bot') {
        await import('../user-bot-gateway/store').then(({ settleBotTurn }) => settleBotTurn(row.action_id, { error: message }));
        state.pending.add(chatId);
      }
      return null;
    });
    if (!prepared) return;
    const { item, resources, mentions, subagentEnabled } = prepared;
    const firstTurn = Boolean(child || pluginFirstTurn);
    const needsGeneratedSession = firstTurn && ['claude-code', 'pi', 'dsh'].includes(chat.provider);
    const sessionId = firstTurn ? (needsGeneratedSession ? chatId : undefined) : chat.session_id;
    const firstTurnPrompt = firstTurn ? [
      (await import('./chat-context-prompt')).buildWeaconChatContextSystemPrompt({ chatId, taskId: task.task_id, provider: chat.provider }),
      await getTaskRequirementPrompt(task.task_id),
    ].filter(Boolean).join('\n\n') : undefined;
    const usesPreferenceLock = ['codex', 'traex', 'dsh', 'antigravity'].includes(chat.provider);
    const dispatchPrepared = async () => {
      if (item.digitalEmployeeGrant) {
        try { await (await import('../user-bot-gateway/digital-employees')).validateDigitalEmployeeMessage(row.message_id, item.digitalEmployeeGrant); }
        catch (error) { return { ok: false, status: 403, actionId: row.action_id, body: { error: error instanceof Error ? error.message : '数字员工授权校验失败' } }; }
      }
      let settings = usesPreferenceLock || item.groupTaskResume
        ? chatSettings((await getChatById(chatId))?.settings_json)
        : prepared.settings;
      let fullAccess = chat.provider === 'antigravity' || item.fullAccess !== false;
      if (item.groupTaskResume) {
        try { await (await import('../user-bot-gateway/group-tasks')).validateGroupTaskResume(chat, task, item.groupTaskResume); }
        catch (error) { return { ok: false, status: 403, actionId: row.action_id, body: { error: error instanceof Error ? error.message : '续聊权限校验失败' } }; }
        ({ settings, fullAccess } = groupTaskTurnPermissions(chat.provider, settings, item.fullAccess === true));
      }
      const turnContext = await queuedTurnContext(item, row.message_id);
      const trustedTurn = (item.messageSource === 'web' || item.messageSource === 'cli' && item.cliOwnerTurn === true)
        && (!item.origin || item.origin === 'user');
      const ownerTurnProof = trustedTurn && chat.chat_kind !== 'temporary-chat';
      const orchestratorTurn = trustedTurn && !item.orchestratorGrant && item.submittedBySsoId === chat.owner_sso_id;
      if (item.orchestratorGrant) {
        const { validateOrchestratorChatGrant, OrchestratorAccessError } = await import('../team-digital-employees/orchestrator-access');
        try { await validateOrchestratorChatGrant(item.orchestratorGrant, chatId); }
        catch (error) {
          if (!(error instanceof OrchestratorAccessError) || error.status === 503) throw error;
          return { ok: false, status: 403, actionId: row.action_id, notDispatched: true,
            body: { code: 'ORCHESTRATOR_REVOKED', error: error.message } };
        }
      }
      if (item.messageSource === 'cli' && item.submittedBySsoId && !pluginFirstTurn) {
        await (await import('./chat-operation-requests')).markChatQueueDispatchAttempt({
          actorSsoId: item.submittedBySsoId, chatId, messageId: row.message_id, actionId: row.action_id,
        });
      }
      if (pluginFirstTurn) {
        try { await (await import('./agent-task-dispatch')).validateAgentTaskFirstTurn(pluginFirstTurn, chatId, row.message_id); }
        catch (error) {
          if (!(error instanceof (await import('../agent-configs/files')).UserAgentConfigError)) throw error;
          return { ok: false, status: error.status, actionId: row.action_id, notDispatched: true, body: { error: error.message } };
        }
      }
      if (needsGeneratedSession && !chat.session_id && !await reserveChatSession(chatId, sessionId! as string)) {
        return { ok: false, status: 409, actionId: row.action_id, notDispatched: true, body: { error: '会话正在初始化' } };
      }
      let turnText = prepared.turnText;
      if (item.mentions?.some(mention => mention?.kind === 'devbox')) {
        const { assertDevboxTargetSendMode, DevboxTargetError, prepareDevboxTargetTurn } = await import('./devbox-target-mentions');
        try {
          assertDevboxTargetSendMode(item.mentions, item.messageSource);
          const user = item.submittedBySsoId ? await (await import('../auth/users')).getUserBySsoId(item.submittedBySsoId) : null;
          const currentChat = user ? await getChatForOperator(user.sso_id, chatId, { allowSharedContinue: false }) : null;
          const currentTask = currentChat && await getTaskForChatOwner(currentChat.owner_sso_id, currentChat.task_id);
          if (!user || !currentChat || !currentTask || currentTask.task_id !== task.task_id || currentTask.agent_id !== task.agent_id) {
            throw new DevboxTargetError('发送者已无权使用该 DevBox 引用', 403);
          }
          const preparedTarget = await prepareDevboxTargetTurn({
            identity: { ssoId: user.sso_id, email: user.email ?? '', username: user.username ?? '' },
            chat: currentChat, task: currentTask, text: item.text, mentions: item.mentions, messageId: row.message_id,
            queuedSnapshots: item.mentions,
          });
          turnText = preparedTarget.prompt;
        } catch (error) {
          if (!(error instanceof DevboxTargetError)) throw error;
          return { ok: false, status: error.status, actionId: row.action_id, notDispatched: true, body: { error: error.message, code: error.code } };
        }
      }
      return dispatchAction(task.agent_id, {
        type: providerAction(chat.provider),
        payload: {
          operation: chat.provider === 'claude-code' ? undefined : 'turn',
          taskId: task.task_id,
          chatId,
          sessionId,
          text: turnText,
          ...(firstTurn ? { subagentInjectionId: row.action_id, agentMentionTurn: true } : {}),
          ...(firstTurnPrompt ? { requirementSystemPrompt: firstTurnPrompt } : {}),
          ...(prepared.agents?.taskAgentRuntime ? { taskAgentRuntime: prepared.agents.taskAgentRuntime } : {}),
          ...(turnContext ? { turnContext } : {}),
          resume: !firstTurn,
          turnOrigin: 'interactive',
          cwdRepo: item.groupTaskResume && chat.chat_kind === 'feature-chat' ? undefined : settings.cwdRepo ?? item.cwdRepo,
          cwdPath: item.groupTaskResume && chat.chat_kind === 'feature-chat' ? '.' : settings.cwdPath ?? item.cwdPath ?? '.',
          mentions,
          resources: resources.map((resource) => ({ resourceId: resource.resourceId, kind: resource.kind })),
          clientUserMessageId: row.message_id,
          ...(item.submittedBySsoId ? { messageId: row.message_id } : {}),
          settings,
          fullAccess: chat.provider === 'claude-code' ? undefined : fullAccess,
          subagentEnabled,
        },
      }, {
        timeoutMs: 120_000, actionId: row.action_id,
        ...(child ? { agentChatActorSsoId: item.submittedBySsoId } : {}),
        ...(ownerTurnProof ? { chatCreationActorSsoId: item.submittedBySsoId } : {}),
        ...(orchestratorTurn ? { orchestratorTurn: true } : {}),
      });
    };
    const dispatchUserPrepared = () => item.origin === 'claude-auto-continue'
      ? dispatchPrepared() : dispatchUserTurn(chatId, dispatchPrepared, item.subagentInjectionResumeId ?? null, row.action_id);
    const dispatch = usesPreferenceLock
      ? await withChatPreferenceLock(chatId, dispatchUserPrepared)
      : await dispatchUserPrepared();
    if (dispatch.ok) {
      await Promise.all([
        ...(item.origin === 'user-bot'
          ? [import('../user-bot-gateway/store').then(({ markQueuedBotTurnRunning }) => markQueuedBotTurnRunning(row.id, row.action_id))]
          : [execute("UPDATE weacon_chat_message_queue SET status = 'running', dispatched_at = CURRENT_TIMESTAMP(3), lease_expires_at = NULL WHERE id = ? AND status = 'dispatching'", [row.id])]),
        markResourcesUsed(resources.map((resource) => resource.resourceId)),
        ...(item.origin === 'claude-auto-continue' ? [] : [touchChatUserMessage(chatId)]),
      ]);
    } else {
      const body = dispatch.body as { ok?: boolean; error?: unknown; code?: string; result?: { acceptance?: unknown } } | null;
      const error = String(body?.error ?? `派发失败 (${dispatch.status})`);
      const deletionPending = dispatch.notDispatched && body?.code === 'CHAT_TREE_DELETING';
      const busy = deletionPending || /active turn|仍在运行|already.*running/i.test(error);
      const unknown = dispatch.status === 504 || body?.result?.acceptance === 'unknown'
        || /acceptance is unknown|reconcile the original action/i.test(error);
      if (child && !busy && !unknown && (dispatch.notDispatched || dispatch.status < 500 || body?.ok === false)) {
        if (await failAgentMentionChild(row, error) && needsGeneratedSession && sessionId) {
          await clearMissingChatSession(chatId, sessionId);
        }
        return;
      }
      if (pluginFirstTurn && !busy && !unknown && needsGeneratedSession && sessionId && (dispatch.notDispatched || dispatch.status < 500)) {
        await clearMissingChatSession(chatId, sessionId);
      }

      if (busy && dispatch.status === 400 && chat.provider === 'codex'
        && await (await import('../codex-api/queue-retry')).retryBusyApiQueueMessage(row.id, row.action_id)) return;
      const status = unknown || ((child || pluginFirstTurn && !dispatch.notDispatched && dispatch.status >= 500) && !busy)
        ? 'dispatch_unknown'
        : busy ? 'queued' : item.origin === 'user-bot' ? 'cancelled' : 'failed';
      if (item.orchestratorGrant && dispatch.notDispatched && body?.code === 'ORCHESTRATOR_REVOKED') {
        await execute(
          "UPDATE weacon_chat_message_queue SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP(3), lease_expires_at = NULL, last_error = ? WHERE id = ? AND status = 'dispatching'",
          [error, row.id],
        );
        state.pending.add(chatId);
        return;
      }
      await execute(
        `UPDATE weacon_chat_message_queue SET status = ?, lease_expires_at = NULL, last_error = ?
          ${dispatch.notDispatched && body?.code === 'DEVBOX_TARGET' ? ", payload_json = JSON_SET(payload_json, '$.inputNotDelivered', true)" : ''}
          WHERE id = ? AND status = 'dispatching'`,
        [status, busy ? `active-turn:${error}` : error, row.id],
      );
      if (item.origin === 'user-bot' && status === 'cancelled') {
        await import('../user-bot-gateway/store').then(({ settleBotTurn }) => settleBotTurn(row.action_id, { error }));
        state.pending.add(chatId);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const closedCliRequest = error instanceof Error && 'code' in error && error.code === 'CLI_QUEUE_DELIVERY_REJECTED';
    await execute(
      `UPDATE weacon_chat_message_queue SET status = '${closedCliRequest ? 'failed' : 'queued'}', lease_expires_at = NULL, last_error = ?
        WHERE chat_id = ? AND status = 'dispatching'`,
      [message, chatId],
    ).catch(() => undefined);
  } finally {
    state.draining.delete(chatId);
    // A terminal callback can race an in-flight busy rejection. Preserve that
    // wake-up and retry once after the current drain releases its local lock.
    if (state.pending.delete(chatId)) void drainChatMessageQueue(chatId);
  }
}

export interface SettledChatMessage {
  chatId: string;
  payload: QueuedChatPayload;
}

export async function settleChatMessage(actionId: string, succeeded: boolean, error?: string, interrupted = false, inputNotDelivered = false): Promise<SettledChatMessage | null> {
  if (inputNotDelivered) await ensureChatMessageQueueSchema();
  else if (!await ensureChatMessageQueueSchema().then(() => true).catch(() => false)) return null;
  return withWeaconTransaction(async (transaction) => {
    const row = await transaction.queryOne<{
      chat_id: string;
      status: ChatMessageQueueRow['status'];
      payload_json: string | QueuedChatPayload;
    }>(
      `SELECT chat_id, status, payload_json FROM weacon_chat_message_queue
        WHERE action_id = ? AND status IN ('queued','dispatching','dispatch_unknown','running') FOR UPDATE`,
      [actionId],
    );
    if (!row) return null;
    const settledPayload = typeof row.payload_json === 'string'
      ? JSON.parse(row.payload_json) as QueuedChatPayload
      : row.payload_json;
    const unsent = !settledPayload.agentMentionChild && !succeeded && !interrupted && inputNotDelivered;
    settledPayload.inputNotDelivered = unsent;
    // An explicit pre-spawn failure proves the input was never delivered;
    // other terminal callbacks keep treating the draft as consumed.
    await transaction.execute(
      `UPDATE weacon_chat_message_queue SET status = ?, completed_at = ${unsent ? 'NULL' : 'CURRENT_TIMESTAMP(3)'},
          payload_json = ?, lease_expires_at = NULL, last_error = ? WHERE action_id = ?`,
      [queueTerminalStatus({ succeeded, interrupted, origin: settledPayload.origin }), JSON.stringify(settledPayload), error ?? null, actionId],
    );
    return { chatId: row.chat_id, payload: settledPayload };
  });
}
