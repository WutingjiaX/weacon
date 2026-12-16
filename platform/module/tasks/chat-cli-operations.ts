import 'server-only';
import type { SessionIdentity } from '../auth';
import { requireDevboxUse } from '../agents/access';
import { getAgent } from '../agents/registry';
import { queryOneWeaconRow } from '../rds';
import { ensureChatMessageOriginsSchema, ensureChatMessageQueueSchema } from '../rds/schema';
import { getChat, getChatById, getTaskForChatOwner } from './registry';
import { isChatProvider, type ChatProvider } from './providers';
import { allowsLocalOperation, isLocalChat, LOCAL_CHAT_READ_ONLY_MESSAGE } from '../local-chats/policy.mjs';
import { withChatRequestIdentity, type ChatRequestAuthorization } from './chat-request-identity';
import type { OrchestratorChatGrant, OrchestratorSource } from '../team-digital-employees/orchestrator-access';
import { queryChatSteering } from './chat-steering';
import { chatSettings } from './app-server';
import { resolveChatSessionTarget } from './chat-session-target';
import { POST as send } from '../../app/api/tasks/chat/send/route';
import { GET as listQueue, POST as enqueue, DELETE as cancelQueue } from '../../app/api/tasks/chat/[chatId]/queue/route';
import { POST as command } from '../../app/api/tasks/chat/[chatId]/command/route';
import { GET as inspect } from '../../app/api/tasks/chat/[chatId]/interaction/route';
import {
  chatOperationReceipt, finishChatOperationRequest, getChatOperationRequest, reserveChatOperationRequest,
  beginChatQueueOperationTracking, chatOperationInputHash, chatQueueReceiptStatus, claimApprovedSend, isUnstartedApprovedSend,
  type ChatOperationResult,
} from './chat-operation-requests';

const OPERATIONS = ['read', 'send', 'queue-add', 'queue-list', 'queue-cancel', 'stop', 'steer', 'inspect', 'receipt'] as const;
type Operation = typeof OPERATIONS[number];
interface SourceContext { taskId: string; provider: ChatProvider; chatId: string }
interface ChatCliFields {
  agentId: string; operation: Operation;
  text?: string; requestId?: string; messageId?: string; sourceContext?: SourceContext;
}
export type ChatCliInput = ChatCliFields & ({ chatId: string; sessionId?: never } | { sessionId: string; chatId?: never });
type ResolvedChatCliInput = ChatCliFields & { chatId: string };
export class ChatCliOperationError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const isMutation = (operation: Operation) => !['read', 'inspect', 'queue-list', 'receipt'].includes(operation);
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function validateChatCliInput(value: unknown): ChatCliInput {
  const body = object(value);
  if (Object.keys(body).some((key) => !['agentId', 'chatId', 'sessionId', 'operation', 'text', 'requestId', 'messageId', 'sourceContext', 'sourceTurn'].includes(key))) {
    throw new ChatCliOperationError('unknown chat operation field');
  }
  const target = body.sessionId === undefined
    ? typeof body.chatId === 'string' && ID.test(body.chatId) ? { chatId: body.chatId } : null
    : body.chatId === undefined && typeof body.sessionId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(body.sessionId) ? { sessionId: body.sessionId } : null;
  if (typeof body.agentId !== 'string' || !ID.test(body.agentId) || !target
    || !OPERATIONS.includes(body.operation as Operation)) throw new ChatCliOperationError('invalid chat operation or target');
  const operation = body.operation as Operation;
  const usesText = ['send', 'queue-add', 'steer'].includes(operation);
  if (usesText && (typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > 1024 * 1024)) throw new ChatCliOperationError('text must be non-empty and at most 1 MiB');
  if (!usesText && body.text !== undefined) throw new ChatCliOperationError('this operation does not accept text');
  if (isMutation(operation) || operation === 'receipt') {
    if (typeof body.requestId !== 'string' || !UUID.test(body.requestId)) throw new ChatCliOperationError('requestId must be a UUID');
  } else if (body.requestId !== undefined) throw new ChatCliOperationError('this operation does not accept requestId');
  if (operation === 'queue-cancel') {
    if (typeof body.messageId !== 'string' || !/^[a-zA-Z0-9_:-]{1,64}$/.test(body.messageId)) throw new ChatCliOperationError('messageId is required');
  } else if (body.messageId !== undefined) throw new ChatCliOperationError('this operation does not accept messageId');
  let sourceContext: SourceContext | undefined;
  if (body.sourceContext !== undefined) {
    const source = object(body.sourceContext);
    if (Object.keys(source).some((key) => !['taskId', 'provider', 'chatId'].includes(key))
      || typeof source.taskId !== 'string' || !ID.test(source.taskId) || typeof source.chatId !== 'string' || !ID.test(source.chatId)
      || !isChatProvider(source.provider)) throw new ChatCliOperationError('invalid Task chat context', 403);
    sourceContext = { taskId: source.taskId, provider: source.provider, chatId: source.chatId };
  }
  // Keep accepting the request shape used by existing Agents.
  if (body.sourceTurn !== undefined) {
    const source = object(body.sourceTurn);
    const { actionId, messageId } = source;
    if (!sourceContext || source.taskId !== sourceContext.taskId || source.chatId !== sourceContext.chatId
      || source.provider !== sourceContext.provider || typeof actionId !== 'string' || !ID.test(actionId)
      || typeof messageId !== 'string' || !ID.test(messageId)
      || Object.keys(source).some((key) => !['taskId', 'chatId', 'provider', 'actionId', 'messageId'].includes(key))) {
      throw new ChatCliOperationError('invalid source turn', 403);
    }
  }
  return { agentId: body.agentId, ...target, operation,
    ...(usesText ? { text: body.text as string } : {}),
    ...(typeof body.requestId === 'string' ? { requestId: body.requestId.toLowerCase() } : {}),
    ...(typeof body.messageId === 'string' ? { messageId: body.messageId } : {}), ...(sourceContext ? { sourceContext } : {}) };
}

export async function authorizeChatCliTarget(input: ResolvedChatCliInput, identity: SessionIdentity) {
  const source = input.sourceContext;
  if (source) {
    const chat = await getChatById(source.chatId);
    const task = chat ? await getTaskForChatOwner(chat.owner_sso_id, source.taskId) : null;
    if (!chat || !task || chat.task_id !== source.taskId || chat.provider !== source.provider
      || task.agent_id !== input.agentId || task.archived_at || task.status === 'deleting') {
      throw new ChatCliOperationError('Task context does not match the bound Agent', 403);
    }
  }
  const chat = await getChat(identity.ssoId, input.chatId);
  if (!chat || chat.owner_sso_id !== identity.ssoId) {
    throw new ChatCliOperationError('chat not found or not owned by the bound Agent account', 404);
  }
  if (!allowsLocalOperation(isLocalChat(chat), input.operation)) throw new ChatCliOperationError(LOCAL_CHAT_READ_ONLY_MESSAGE, 409);

  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!task) throw new ChatCliOperationError('task not found', 404);
  if (input.operation !== 'read') {
    if (task.archived_at || task.status === 'deleting') throw new ChatCliOperationError('task is archived or deleting', 409);
    await requireDevboxUse(task.agent_id, identity);
  }

  const origin = source && source.chatId !== input.chatId ? { chatId: source.chatId, taskId: source.taskId } : undefined;
  const canAuthorizeOwnerTurn = input.operation === 'send' || input.operation === 'queue-add';
  return { chat, task, authorization: { origin, canAuthorizeOwnerTurn } };
}

type OperationContext = Omit<Awaited<ReturnType<typeof authorizeChatCliTarget>>, 'authorization'> & { authorization: ChatRequestAuthorization };

async function delegate(context: OperationContext, identity: SessionIdentity, method: string, path: string, body: unknown,
  handler: (request: Request) => Promise<Response>): Promise<ChatOperationResult> {
  const request = new Request(`http://weacon.internal${path}`, { method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const response = await withChatRequestIdentity(request, identity, () => handler(request), context.authorization);
  return { statusCode: response.status, body: object(await response.json()) };
}

function normalizeMutation(input: ResolvedChatCliInput, result: ChatOperationResult): ChatOperationResult {
  const raw = result.body, nested = object(raw.body);
  const delivery = typeof raw.delivery === 'string' ? raw.delivery : object(raw.delivery).status;
  const knownRejected = raw.notDispatched === true
    || result.statusCode >= 400 && result.statusCode < 500 && !raw.actionId && !raw.body;
  const status = ['accepted', 'pending', 'rejected', 'unknown'].includes(String(delivery)) ? String(delivery)
    : raw.ok === true ? input.operation === 'queue-add' || raw.queued === true ? 'queued' : 'accepted'
      : knownRejected ? 'rejected' : 'unknown';
  const body: Record<string, unknown> = { ok: raw.ok === true, status, requestId: input.requestId, chatId: input.chatId };
  // Keep receipts metadata-only: no title, prompt, provider transcript, or generic native body.
  for (const key of ['actionId', 'messageId', 'sessionId', 'provider', 'runId', 'nativeMessageId', 'delivery', 'command', 'reconciled', 'queued', 'code']) {
    if (raw[key] !== undefined && (raw[key] === null || ['string', 'number', 'boolean'].includes(typeof raw[key]))) body[key] = raw[key];
  }
  const native = object(raw.result);
  if (input.operation === 'stop') body.result = { ...(typeof native.interrupted === 'boolean' ? { interrupted: native.interrupted } : {}),
    ...(typeof native.reason === 'string' ? { reason: native.reason.slice(0, 512) } : {}) };
  const error = typeof raw.error === 'string' ? raw.error : typeof nested.error === 'string' ? nested.error : undefined;
  if (error) body.error = error.slice(0, 1024);
  if (status === 'pending' || status === 'unknown') return { statusCode: 202, body: { ...body, ok: false } };
  const rejectedStatus = result.statusCode >= 400 && result.statusCode < 500 ? result.statusCode
    : typeof raw.status === 'number' && raw.status >= 400 && raw.status < 500 ? raw.status : 409;
  return { statusCode: status === 'rejected' ? rejectedStatus : result.statusCode, body };
}

async function pendingQueue(chatId: string): Promise<boolean> {
  await ensureChatMessageQueueSchema();
  return Boolean(await queryOneWeaconRow<{ present: number }>(
    `SELECT 1 AS present FROM weacon_chat_message_queue WHERE chat_id = ?
      AND status IN ('queued','failed','steering','dispatch_unknown','dispatching','running')
      AND (status <> 'failed' OR completed_at IS NULL) LIMIT 1`, [chatId]));
}

async function executeMutation(input: ResolvedChatCliInput, identity: SessionIdentity,
  context: OperationContext, claimSend?: (queue: boolean) => Promise<boolean>): Promise<ChatOperationResult | null> {
  const params = { params: Promise.resolve({ chatId: input.chatId }) };
  if (input.operation === 'stop') return delegate(context, identity, 'POST', '/api/tasks/chat/command', { command: 'stop' }, (req) => command(req, params));
  if (input.operation === 'queue-cancel') return delegate(context, identity, 'DELETE', `/api/tasks/chat/queue?id=${encodeURIComponent(input.messageId!)}`, undefined, (req) => cancelQueue(req, params));
  if (input.operation === 'steer') return delegate(context, identity, 'POST', '/api/tasks/chat/send',
    { chatId: input.chatId, text: input.text, steer: true, clientUserMessageId: input.requestId, requestId: input.requestId }, send);
  let queued = input.operation === 'queue-add';
  if (!queued) {
    const agent = await getAgent(context.task.agent_id);
    if (!agent) throw new ChatCliOperationError('target Agent is unavailable', 409);
    const active: unknown = typeof agent.active_chats === 'string' ? JSON.parse(agent.active_chats) : agent.active_chats;
    queued = await pendingQueue(input.chatId) || Array.isArray(active) && active.includes(input.chatId);
    if (!queued && context.chat.session_id && context.chat.provider !== 'pi') {
      const state = await delegate(context, identity, 'GET', '/api/tasks/chat/interaction', undefined, (req) => inspect(req, params));
      if (state.body.ok !== true) return state;
      queued = state.body.turnActive === true || state.body.active === true || ['responding', 'background', 'awaiting-user'].includes(String(state.body.phase));
    }
  }
  if (queued && !context.chat.session_id) {
    throw new ChatCliOperationError('queue requires an initialized Chat session; send the first message normally', 409);
  }
  if (claimSend && !await claimSend(queued)) return null;
  if (queued) {
    if (!claimSend) await beginChatQueueOperationTracking(identity.ssoId, input.requestId!, input.chatId);
    const result = await delegate(context, identity, 'POST', '/api/tasks/chat/queue', {
      id: input.requestId, text: input.text, fullAccess: chatSettings(context.chat.settings_json).subagentFullAccess !== false,
    }, (req) => enqueue(req, params));
    return { ...result, body: { ...result.body, ...(result.body.ok === true ? { queued: true } : {}) } };
  }
  return delegate(context, identity, 'POST', '/api/tasks/chat/send', {
    chatId: input.chatId, text: input.text, requestId: input.requestId, fullAccess: chatSettings(context.chat.settings_json).subagentFullAccess !== false,
  }, send);
}

async function receipt(input: ResolvedChatCliInput, identity: SessionIdentity,
  context: OperationContext): Promise<ChatOperationResult> {
  const row = await getChatOperationRequest(identity.ssoId, input.requestId!);
  if (!row || row.chat_id !== input.chatId || row.agent_id !== input.agentId
    || Number(row.orchestrator_team_id ?? 0) !== (context.authorization.orchestrator?.source.teamId ?? 0)) {
    throw new ChatCliOperationError('request receipt not found', 404);
  }
  const pending = row.status === 'pending' || row.status === 'unknown';
  if (pending && row.operation === 'steer') {
    const result = await queryChatSteering(context.chat.owner_sso_id, input.chatId, row.message_id ?? row.request_id);
    return finishChatOperationRequest(row, normalizeMutation({ ...input, operation: 'steer' }, { statusCode: result.status, body: { ...result } }));
  }
  if (row.message_id && ['send', 'queue-add'].includes(row.operation)) {
    const steered = await queryOneWeaconRow<{ attempt_id: string; message_id: string; run_id: string }>(
      `SELECT delivery.attempt_id, delivery.message_id, delivery.run_id FROM weacon_chat_message_deliveries delivery
        JOIN weacon_chat_message_attributions attribution ON attribution.chat_id = delivery.chat_id
          AND attribution.message_id = delivery.message_id AND attribution.action_id = delivery.attempt_id
        WHERE delivery.owner_sso_id = ? AND delivery.chat_id = ? AND delivery.source_queue_id = ?
          AND delivery.status = 'accepted' AND delivery.run_id <> '' AND attribution.actor_sso_id = ? LIMIT 1`,
      [context.chat.owner_sso_id, input.chatId, row.message_id, row.actor_sso_id]);
    if (steered) return finishChatOperationRequest(row, { statusCode: 200, body: {
      ok: true, status: 'accepted', requestId: row.request_id, chatId: row.chat_id, messageId: row.message_id,
      actionId: steered.attempt_id, steeringMessageId: steered.message_id, runId: steered.run_id,
    } });
    const queued = await queryOneWeaconRow<{ status: string; action_id: string; last_error: string | null; dispatched_at: string | null }>(
      'SELECT status, action_id, last_error, dispatched_at FROM weacon_chat_message_queue WHERE chat_id = ? AND message_id = ?', [input.chatId, row.message_id]);
    if (queued) {
      const { accepted, rejected, status, executionStatus } = chatQueueReceiptStatus(row, queued);
      return finishChatOperationRequest(row, { statusCode: accepted ? 200 : rejected ? 409 : 202,
        body: { ok: accepted || status === 'queued', status, requestId: row.request_id, chatId: row.chat_id,
          messageId: row.message_id, actionId: queued.action_id, queueStatus: queued.status,
          ...(executionStatus ? { executionStatus, executionStatusSource: 'queue' } : {}),
          ...(queued.last_error ? { [accepted ? 'executionError' : 'error']: queued.last_error.slice(0, 1024) } : {}) } });
    }
  }
  return chatOperationReceipt(row);
}

export async function executeChatCliOperation(request: ChatCliInput, identity: SessionIdentity, orchestrator?: OrchestratorSource,
  approvedGrant?: OrchestratorChatGrant): Promise<ChatOperationResult> {
  const { sessionId, ...fields } = request;
  const input: ResolvedChatCliInput = { ...fields,
    chatId: sessionId === undefined ? request.chatId! : await resolveChatSessionTarget(sessionId, identity.ssoId) };
  const context: OperationContext = orchestrator
    ? await authorizeOrchestratorOperation(input, orchestrator, approvedGrant)
    : await authorizeChatCliTarget(input, identity);
  if (input.operation === 'read') {
    if (!context.chat.session_id) throw new ChatCliOperationError('目标对话尚未生成 session', 409);
    const { prepareLinkedChatMentions } = await import('./linked-chat-sessions');
    // Reading files does not inject a recursive prompt. Source identity was
    // authenticated above; self/parent reads are safe without mention recursion.
    const [main] = await prepareLinkedChatMentions({ viewerSsoId: identity.ssoId,
      sourceChatId: '', sourceTask: { agent_id: input.agentId }, targetChatIds: [input.chatId], tolerateUnavailable: true });
    return { statusCode: 200, body: { ok: true, chatId: input.chatId, sessions: [
      { ...main, subchats: undefined, parentChatId: null }, ...(main.subchats ?? []),
    ] } };
  }
  if (context.authorization.origin && ['send', 'queue-add', 'steer'].includes(input.operation)) {
    try { await ensureChatMessageOriginsSchema(); }
    catch (error) { throw new ChatCliOperationError(error instanceof Error ? error.message : '来源记录不可用', 503); }
  }
  const params = { params: Promise.resolve({ chatId: input.chatId }) };
  if (input.operation === 'inspect') return delegate(context, identity, 'GET', '/api/tasks/chat/interaction', undefined, (req) => inspect(req, params));
  if (input.operation === 'queue-list') return delegate(context, identity, 'GET', '/api/tasks/chat/queue', undefined, (req) => listQueue(req, params));
  if (input.operation === 'receipt') return receipt(input, identity, context);
  const inputHash = chatOperationInputHash(input, orchestrator?.teamId);
  const approvedOrchestratorSend = Boolean(orchestrator && approvedGrant);
  const reservation = await reserveChatOperationRequest({ actorSsoId: identity.ssoId, requestId: input.requestId!,
    agentId: input.agentId, chatId: input.chatId, operation: input.operation, inputHash, orchestratorTeamId: orchestrator?.teamId,
    approvedOrchestratorSend });
  const recoverable = approvedOrchestratorSend && isUnstartedApprovedSend(reservation.row);
  if (approvedOrchestratorSend ? !recoverable : !reservation.created) return chatOperationReceipt(reservation.row);
  let dispatchStarted = false;
  const claimSend = recoverable ? async (queue: boolean) => {
    dispatchStarted = await claimApprovedSend(reservation.row, queue);
    return dispatchStarted;
  } : undefined;
  let result: ChatOperationResult;
  try {
    const mutation = await executeMutation(input, identity, context, claimSend);
    if (!mutation) return chatOperationReceipt(await getChatOperationRequest(identity.ssoId, input.requestId!) ?? reservation.row);
    result = normalizeMutation(input, mutation);
  }
  catch (error) {
    const rejected = error instanceof ChatCliOperationError;
    if (recoverable && !dispatchStarted && (!rejected || error.status >= 500)) throw error;
    result = { statusCode: rejected ? error.status : 202, body: { ok: false, status: rejected ? 'rejected' : 'unknown',
      requestId: input.requestId, chatId: input.chatId, error: error instanceof Error ? error.message.slice(0, 1024) : 'operation result unknown' } };
  }
  const onlyUnstartedApprovedSend = recoverable && !dispatchStarted;
  if (onlyUnstartedApprovedSend && result.body.status !== 'rejected') {
    throw new ChatCliOperationError('目标对话的派发准备暂不可用', 503);
  }
  try { return await finishChatOperationRequest(reservation.row, result, { onlyUnstartedApprovedSend }); }
  catch (error) {
    if (onlyUnstartedApprovedSend) throw error;
    return { statusCode: 202, body: { ok: false, status: 'unknown', requestId: input.requestId,
      chatId: input.chatId, error: '结果持久化暂不可用，请查询原请求；不要重复发送' } };
  }
}

async function authorizeOrchestratorOperation(input: ResolvedChatCliInput, source: OrchestratorSource,
  approvedGrant?: OrchestratorChatGrant): Promise<OperationContext> {
  if (!['send', 'inspect', 'receipt'].includes(input.operation) || input.chatId === source.chatId) {
    throw new ChatCliOperationError('Orchestrator 不支持该操作或目标', 403);
  }
  if (approvedGrant && (input.operation !== 'send' || approvedGrant.source !== source)) {
    throw new ChatCliOperationError('派单审批身份不匹配', 403);
  }
  const { requireCurrentOrchestrator, resolveOrchestratorChat, validateOrchestratorChatGrant } = await import('../team-digital-employees/orchestrator-access');
  if (!approvedGrant) await requireCurrentOrchestrator(source);
  const { chat, task, grant } = approvedGrant
    ? await validateOrchestratorChatGrant(approvedGrant, input.chatId)
    : await resolveOrchestratorChat(source, input.chatId);
  if (input.operation === 'send' && task.agent_id !== source.agentId && !approvedGrant) {
    throw new ChatCliOperationError('跨 DevBox 派单需要目标所有者审批', 403);
  }
  return { chat, task, authorization: { orchestrator: grant,
    ...(source.kind !== 'host' ? { origin: { chatId: source.chatId, taskId: source.taskId } } : {}),
  } };
}
