import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { chatSharingSchemaAvailable, ensureChatSharingSchema } from '../rds/schema';
import { getChatById, getTaskForChatOwner } from './registry';
import { providerAction } from './providers';

export interface ChatOperationRequestRow {
  request_key: string;
  actor_sso_id: string;
  request_id: string;
  agent_id: string;
  chat_id: string;
  operation: string;
  input_hash: string;
  status: string;
  http_status: number | null;
  result_json: string | Record<string, unknown> | null;
  action_id: string | null;
  message_id: string | null;
  orchestrator_team_id?: number | null;
}
export interface ChatOperationResult { statusCode: number; body: Record<string, unknown> }
export class ChatOperationRequestConflict extends Error {
  readonly status = 409;
}

export function chatOperationRequestKey(actorSsoId: string, requestId: string): string {
  return createHash('sha256').update(`${actorSsoId}\0${requestId.toLowerCase()}`).digest('hex');
}

export function chatOperationInputHash(input: {
  agentId: string; chatId: string; operation: string; text?: string; messageId?: string;
  sourceContext?: { taskId: string; chatId: string; provider: string };
}, orchestratorTeamId?: number) {
  return createHash('sha256').update(JSON.stringify({
    agentId: input.agentId, chatId: input.chatId, operation: input.operation,
    text: input.text ?? null, messageId: input.messageId ?? null, sourceContext: input.sourceContext ?? null,
    ...(orchestratorTeamId ? { orchestratorTeamId } : {}),
  })).digest('hex');
}

/** Ordinary operations dispatch once per reservation. Approved sends claim a separate dispatch step. */
export async function reserveChatOperationRequest(input: {
  actorSsoId: string; requestId: string; agentId: string; chatId: string;
  operation: string; inputHash: string;
  orchestratorTeamId?: number;
  approvedOrchestratorSend?: boolean;
}): Promise<{ row: ChatOperationRequestRow; created: boolean }> {
  await ensureChatSharingSchema();
  const key = chatOperationRequestKey(input.actorSsoId, input.requestId);
  return withWeaconTransaction(async (transaction) => {
    const delivery = ['send', 'steer', 'queue-add'].includes(input.operation);
    const inserted = await transaction.execute(
      `INSERT IGNORE INTO weacon_chat_operation_requests
        (request_key, actor_sso_id, request_id, agent_id, chat_id, operation, input_hash, action_id, message_id, result_json${input.orchestratorTeamId ? ', orchestrator_team_id' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?${input.orchestratorTeamId ? ', ?' : ''})`,
      [key, input.actorSsoId, input.requestId.toLowerCase(), input.agentId, input.chatId, input.operation,
        input.inputHash, input.operation === 'send' ? input.requestId : null, delivery ? input.requestId : null,
        input.approvedOrchestratorSend ? JSON.stringify({ approvedSend: 'reserved' }) : null,
        ...(input.orchestratorTeamId ? [input.orchestratorTeamId] : [])],
    );
    const row = await transaction.queryOne<ChatOperationRequestRow>(
      'SELECT * FROM weacon_chat_operation_requests WHERE request_key = ? FOR UPDATE', [key]);
    if (!row) throw new Error('Chat operation reservation could not be loaded');
    if (row.actor_sso_id !== input.actorSsoId || row.input_hash !== input.inputHash
      || row.chat_id !== input.chatId || row.operation !== input.operation || row.agent_id !== input.agentId
      || Number(row.orchestrator_team_id ?? 0) !== (input.orchestratorTeamId ?? 0)) {
      throw new ChatOperationRequestConflict('requestId 已用于不同操作、内容或目标，请先查询原请求');
    }
    return { row, created: inserted.affectedRows === 1 };
  });
}

export async function getChatOperationRequest(actorSsoId: string, requestId: string): Promise<ChatOperationRequestRow | null> {
  await ensureChatSharingSchema();
  return queryOneWeaconRow<ChatOperationRequestRow>(
    'SELECT * FROM weacon_chat_operation_requests WHERE request_key = ? AND actor_sso_id = ?',
    [chatOperationRequestKey(actorSsoId, requestId), actorSsoId]);
}

/** Creation and its receipt commit together, unlike requests that dispatch a remote turn. */
export async function commitChatCreation(input: {
  actorSsoId: string; requestId: string; agentId: string; inputHash: string;
  orchestratorTeamId?: number;
}, transaction: WeaconTransaction, create: (chatId: string) => Promise<Record<string, unknown>>): Promise<ChatOperationResult> {
  const key = chatOperationRequestKey(input.actorSsoId, input.requestId);
  const candidateChatId = randomUUID();
  // Take an exclusive lock on conflict. INSERT IGNORE takes a shared lock and
  // simultaneous replays can deadlock when they upgrade it for SELECT FOR UPDATE.
  await transaction.execute(
    `INSERT INTO weacon_chat_operation_requests
      (request_key, actor_sso_id, request_id, agent_id, chat_id, operation, input_hash${input.orchestratorTeamId ? ', orchestrator_team_id' : ''})
     VALUES (?, ?, ?, ?, ?, 'create', ?${input.orchestratorTeamId ? ', ?' : ''})
     ON DUPLICATE KEY UPDATE request_key = request_key`,
    [key, input.actorSsoId, input.requestId, input.agentId, candidateChatId, input.inputHash,
      ...(input.orchestratorTeamId ? [input.orchestratorTeamId] : [])],
  );
  const row = await transaction.queryOne<ChatOperationRequestRow>(
    'SELECT * FROM weacon_chat_operation_requests WHERE request_key = ? FOR UPDATE', [key]);
  if (!row) throw new Error('Chat creation receipt could not be loaded');
  assertChatCreationRequest(row, input);
  if (row.chat_id !== candidateChatId) return chatOperationReceipt(row);
  const result = await create(row.chat_id);
  return writeChatOperationResult(transaction, row, { statusCode: 200, body: {
    ...result, ok: true, status: 'accepted', requestId: row.request_id, chatId: row.chat_id,
  } });
}

export function assertChatCreationRequest(row: ChatOperationRequestRow, input: {
  actorSsoId: string; agentId: string; inputHash: string;
  orchestratorTeamId?: number;
}): void {
  if (row.operation !== 'create' || row.actor_sso_id !== input.actorSsoId
    || row.agent_id !== input.agentId || row.input_hash !== input.inputHash
    || Number(row.orchestrator_team_id ?? 0) !== (input.orchestratorTeamId ?? 0)) {
    throw new ChatOperationRequestConflict('requestId 已用于不同操作、内容或目标，请先查询原请求');
  }
}

export function chatOperationResultBody(row: ChatOperationRequestRow): Record<string, unknown> {
  const raw: unknown = typeof row.result_json === 'string' ? JSON.parse(row.result_json) : row.result_json;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

export function isUnstartedApprovedSend(row: ChatOperationRequestRow): boolean {
  return row.operation === 'send' && row.status === 'pending' && row.http_status === null
    && chatOperationResultBody(row).approvedSend === 'reserved';
}

/** Only the worker that claims this reservation may invoke the send or enqueue handler. */
export async function claimApprovedSend(row: ChatOperationRequestRow, queue: boolean): Promise<boolean> {
  const claimed = await executeWeacon(
    `UPDATE weacon_chat_operation_requests
       SET result_json = ?, updated_at = CURRENT_TIMESTAMP(3)
     WHERE request_key = ? AND status = 'pending' AND http_status IS NULL
       AND JSON_UNQUOTE(JSON_EXTRACT(result_json, '$.approvedSend')) = 'reserved'`,
    [JSON.stringify({ approvedSend: 'started', ...(queue ? { queueDeliveryTracking: 1 } : {}) }), row.request_key],
  );
  return claimed.affectedRows === 1;
}

export function chatOperationReceipt(row: ChatOperationRequestRow): ChatOperationResult {
  const body = chatOperationResultBody(row);
  if (row.status === 'accepted') {
    const accepted = { ...body, ok: true, status: 'accepted',
      ...(body?.delivery ? { delivery: 'accepted' } : {}),
      requestId: row.request_id, chatId: row.chat_id, actionId: row.action_id, messageId: row.message_id };
    delete (accepted as Record<string, unknown>).error;
    return { statusCode: 200, body: accepted };
  }
  if (row.http_status) return { statusCode: row.http_status, body: { ...body, requestId: row.request_id, chatId: row.chat_id } };
  // An ordinary receipt without a result can still correspond to a live dispatch.
  return { statusCode: 202, body: { ok: false, status: 'unknown', requestId: row.request_id,
    chatId: row.chat_id, actionId: row.action_id, messageId: row.message_id,
    error: '请求已登记，接收结果待确认；请继续查询原请求，不要使用新 ID 重发' } };
}

/** Read-only queue projection. Only the CLI commits this observation under the operation lock. */
export function chatQueueReceiptStatus(row: ChatOperationRequestRow, queued: { status: string; dispatched_at: string | null }) {
  const facts = chatOperationResultBody(row);
  const accepted = row.status === 'accepted' || Boolean(queued.dispatched_at) || ['running', 'succeeded'].includes(queued.status);
  const terminal = ['failed', 'cancelled'].includes(queued.status);
  const rejected = !accepted && terminal && facts.queueDeliveryTracking === 1 && !facts.dispatchAttemptedActionId;
  const status = accepted ? 'accepted' : rejected ? 'rejected'
    : queued.status === 'queued' && !facts.dispatchAttemptedActionId ? 'queued' : 'unknown';
  const executionStatus = accepted && (terminal || queued.status === 'succeeded') ? queued.status : undefined;
  return { accepted, rejected, status, executionStatus };
}

/** Callback acceptance is stronger than a late timeout or rejection response. */
async function writeChatOperationResult(transaction: WeaconTransaction, current: ChatOperationRequestRow,
  result: ChatOperationResult): Promise<ChatOperationResult> {
    const previous = chatOperationResultBody(current);
    let incomingStatus = typeof result.body.status === 'string' ? result.body.status : result.body.ok === true ? 'accepted' : 'unknown';
    if (current.status === 'accepted' && incomingStatus !== 'accepted') return chatOperationReceipt(current);
    if (previous.queueDeliveryRejected === true && incomingStatus !== 'accepted') return chatOperationReceipt(current);
    if (incomingStatus === 'rejected' && ['send', 'queue-add'].includes(current.operation)
      && ['failed', 'cancelled'].includes(String(result.body.queueStatus))) {
      // The service may have read the request before the dispatcher acquired
      // this row lock. Decide non-delivery using the latest locked facts, not
      // that earlier snapshot; retaining the marker alone is insufficient.
      if (previous.queueDeliveryTracking !== 1 || previous.dispatchAttemptedActionId) {
        incomingStatus = 'unknown';
        result = { statusCode: 202, body: { ...result.body, ok: false, status: 'unknown',
          error: '缺少可靠的未派发证明，接收结果待确认；请查询原请求，不要重复发送' } };
      } else {
        // Once this negative receipt is committed, a later queue retry must
        // never start this same request. The dispatcher checks this under the
        // identical lock before recording its attempt and before provider IO.
        result = { ...result, body: { ...result.body, queueDeliveryRejected: true } };
      }
    }
    const body = { ...(current.status === 'accepted' ? previous : {}), ...result.body };
    // These facts are written before enqueue/provider IO. A late HTTP result
    // must not erase them and misclassify an uncertain cancellation as unsent.
    for (const field of ['queueDeliveryTracking', 'dispatchAttemptedActionId', 'queueDeliveryRejected']) {
      if (previous[field] !== undefined && body[field] === undefined) body[field] = previous[field];
    }
    if (previous.executionStatus && (previous.executionStatusSource === 'callback' || !body.executionStatus)) {
      body.executionStatus = previous.executionStatus;
      if (previous.executionStatusSource) body.executionStatusSource = previous.executionStatusSource;
      if (previous.executionError) body.executionError = previous.executionError;
      else if (previous.executionStatusSource === 'callback') delete body.executionError;
    }
    if (result.body.executionStatusSource === 'callback' && previous.executionStatusSource !== 'callback' && !result.body.executionError) delete body.executionError;
    const status = current.status === 'accepted' ? 'accepted' : incomingStatus;
    if (status === 'accepted') { body.ok = true; body.status = 'accepted'; delete body.error; }
    const actionId = typeof body.actionId === 'string' ? body.actionId : current.action_id;
    const messageId = typeof body.messageId === 'string' ? body.messageId : current.message_id;
    await transaction.execute(
      `UPDATE weacon_chat_operation_requests SET status = ?, http_status = ?, result_json = ?,
        action_id = ?, message_id = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE request_key = ?`,
      [status, status === 'accepted' ? 200 : result.statusCode, JSON.stringify(body), actionId, messageId, current.request_key]);
    return { statusCode: status === 'accepted' ? 200 : result.statusCode, body };
}

export async function finishChatOperationRequest(row: ChatOperationRequestRow, result: ChatOperationResult,
  options: { onlyUnstartedApprovedSend?: boolean } = {}): Promise<ChatOperationResult> {
  return withWeaconTransaction(async (transaction) => {
    const current = await transaction.queryOne<ChatOperationRequestRow>(
      'SELECT * FROM weacon_chat_operation_requests WHERE request_key = ? FOR UPDATE', [row.request_key]);
    if (!current) throw new Error('Chat operation reservation disappeared');
    if (options.onlyUnstartedApprovedSend && !isUnstartedApprovedSend(current)) return chatOperationReceipt(current);
    return writeChatOperationResult(transaction, current, result);
  });
}

/** Establish negative-delivery evidence before a new CLI request enters the queue. */
export async function beginChatQueueOperationTracking(actorSsoId: string, requestId: string, chatId: string): Promise<void> {
  const row = await getChatOperationRequest(actorSsoId, requestId);
  if (!row || row.chat_id !== chatId || !['send', 'queue-add'].includes(row.operation)) throw new Error('CLI queue request reservation missing');
  await finishChatOperationRequest(row, { statusCode: 202, body: {
    ok: false, status: 'pending', requestId: row.request_id, chatId, queueDeliveryTracking: 1,
  } });
}

function closedCliQueueRequestError(): Error {
  return Object.assign(new Error('此 CLI 请求已确认未派发并关闭；请移回输入框，使用新的请求 ID 发送'), {
    code: 'CLI_QUEUE_DELIVERY_REJECTED', status: 409,
  });
}

/** A closed logical request cannot be reopened by the web queue's Retry button. */
export async function assertChatQueueOperationOpen(input: { actorSsoId: string; chatId: string; messageId: string }, transaction?: WeaconTransaction): Promise<void> {
  if (!await chatSharingSchemaAvailable()) return;
  const row = transaction ? await transaction.queryOne<ChatOperationRequestRow>(
    'SELECT * FROM weacon_chat_operation_requests WHERE request_key = ? AND actor_sso_id = ? FOR UPDATE',
    [chatOperationRequestKey(input.actorSsoId, input.messageId), input.actorSsoId])
    : await getChatOperationRequest(input.actorSsoId, input.messageId);
  if (row?.chat_id === input.chatId && row.message_id === input.messageId && chatOperationResultBody(row).queueDeliveryRejected === true) {
    throw closedCliQueueRequestError();
  }
}

/** CLI-only queue hook. Storage failure prevents provider IO; older schemas remain unchanged. */
export async function markChatQueueDispatchAttempt(input: {
  actorSsoId: string; chatId: string; messageId: string; actionId: string;
}): Promise<void> {
  if (!await chatSharingSchemaAvailable()) return;
  await withWeaconTransaction(async (transaction) => {
    const row = await transaction.queryOne<ChatOperationRequestRow>(
      'SELECT * FROM weacon_chat_operation_requests WHERE request_key = ? FOR UPDATE',
      [chatOperationRequestKey(input.actorSsoId, input.messageId)]);
    if (!row || row.actor_sso_id !== input.actorSsoId || row.chat_id !== input.chatId || row.message_id !== input.messageId
      || !['send', 'queue-add'].includes(row.operation)) throw new Error('CLI queue request reservation missing');
    if (chatOperationResultBody(row).queueDeliveryRejected === true) {
      throw closedCliQueueRequestError();
    }
    const attribution = await transaction.queryOne<{ actor_sso_id: string }>(
      'SELECT actor_sso_id FROM weacon_chat_message_attributions WHERE chat_id = ? AND message_id = ? AND actor_sso_id = ? FOR UPDATE',
      [input.chatId, input.messageId, input.actorSsoId]);
    if (!attribution) throw new Error('CLI queue message attribution missing');
    // Busy retries may rotate only the transport attempt. Keep its proven
    // actor/message mapping in the same transaction as the dispatch fence.
    await transaction.execute(
      'UPDATE weacon_chat_message_attributions SET action_id = ? WHERE chat_id = ? AND message_id = ? AND actor_sso_id = ?',
      [input.actionId, input.chatId, input.messageId, input.actorSsoId]);
    await writeChatOperationResult(transaction, row, { statusCode: 202, body: {
      ok: false, status: 'pending', requestId: row.request_id, chatId: row.chat_id,
      dispatchAttemptedActionId: input.actionId,
    } });
  });
}

/** Reliable callbacks can confirm acceptance after the CLI or Platform HTTP exchange timed out. */
export async function acceptChatOperationCallback(input: {
  agentId?: string; actionId?: string; actionType?: string; stage: string; payload: Record<string, unknown>;
}): Promise<void> {
  const terminal = input.stage === 'chat-done' || input.stage === 'chat-failed';
  if (!terminal && input.stage !== 'started' && input.stage !== 'message-accepted') return;
  if (input.stage !== 'message-accepted' && input.payload.operation !== undefined && input.payload.operation !== 'turn') return;
  if (!await chatSharingSchemaAvailable()) return;
  const chatId = typeof input.payload.chatId === 'string' ? input.payload.chatId : '';
  const messageId = typeof input.payload.messageId === 'string' ? input.payload.messageId : '';
  if (!chatId || !input.agentId || !input.actionId) return;
  const chat = await getChatById(chatId);
  if (!chat) return;
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (task?.agent_id !== input.agentId || (input.payload.taskId !== undefined && input.payload.taskId !== chat.task_id)) {
    throw new Error('Chat operation callback target Agent or Task mismatch');
  }
  if (input.actionType !== undefined && input.actionType !== providerAction(chat.provider)) throw new Error('Chat operation callback Provider mismatch');
  // Terminal events from an old consumer without the action type cannot prove
  // that a provider turn, rather than a command, was the accepted operation.
  if (terminal && input.actionType === undefined) return;
  // row.agent_id identifies the invoking machine. A cross-device target callback
  // is authorized above through the Chat's own Task, never through that source ID.
  const inserted = input.stage === 'message-accepted';
  const rows = await queryWeaconRows<ChatOperationRequestRow>(
    `SELECT request.* FROM weacon_chat_operation_requests request
      WHERE request.chat_id = ? AND ${inserted ? "request.operation = 'steer' AND request.message_id = ?" : "request.operation IN ('send','queue-add')"}
        AND EXISTS (SELECT 1 FROM weacon_chat_message_attributions attribution
          WHERE attribution.chat_id = request.chat_id AND attribution.message_id = request.message_id
            AND attribution.actor_sso_id = request.actor_sso_id
            ${inserted ? `AND EXISTS (SELECT 1 FROM weacon_chat_message_deliveries delivery
              WHERE delivery.chat_id = request.chat_id AND delivery.message_id = request.message_id
                AND delivery.attempt_id = attribution.action_id AND delivery.run_id = ?)` : 'AND attribution.action_id = ?'})`,
    inserted ? [chatId, messageId, typeof input.payload.runId === 'string' ? input.payload.runId : ''] : [chatId, input.actionId]);
  for (const row of rows) {
    const current = chatOperationReceipt(row);
    const body = { ...current.body, ok: true, status: 'accepted',
      ...(row.operation === 'steer' ? { delivery: 'accepted' } : {}),
      requestId: row.request_id, chatId: row.chat_id,
      actionId: inserted ? row.action_id : input.actionId,
      messageId: row.message_id,
      ...(typeof input.payload.nativeMessageId === 'string' ? { nativeMessageId: input.payload.nativeMessageId } : {}) };
    if (terminal) {
      (body as Record<string, unknown>).executionStatus = input.stage === 'chat-done' ? 'succeeded'
        : input.payload.interrupted === true ? 'interrupted' : 'failed';
      (body as Record<string, unknown>).executionStatusSource = 'callback';
      if (typeof input.payload.error === 'string') (body as Record<string, unknown>).executionError = input.payload.error.slice(0, 1024);
      else delete (body as Record<string, unknown>).executionError;
    }
    delete (body as Record<string, unknown>).error;
    await finishChatOperationRequest(row, { statusCode: 200, body });
  }
}
