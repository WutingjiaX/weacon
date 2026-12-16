import { isCodexPlatformCommand } from '../../app/lib/composerSubmitIntent.mjs';
import 'server-only';
import { createHash } from 'node:crypto';
import { dispatchAction } from '../agents/registry';
import { chatSettings } from './app-server';
import { providerAction } from './providers';
import { getChatById, getTaskForChatOwner, touchChatUserMessage, type TaskChatRow } from './registry';
import { resolveReadyResources, markResourcesUsed } from './resources';
import { prepareLinkedChatMentions } from './linked-chat-sessions';
import { assertNoSelfChatMention, ChatMentionValidationError, pruneChatMentions } from '../../app/lib/chatMentions.mjs';
import { reserveChatDelivery, getChatDelivery, settleChatDelivery, type ChatDeliveryRow } from './chat-delivery-ledger';

export type DeliveryStatus = 'accepted' | 'pending' | 'rejected' | 'unknown';
export interface SteeringResponse {
  ok: boolean;
  status: number;
  delivery: DeliveryStatus;
  messageId: string;
  runId?: string;
  nativeMessageId?: string;
  error?: string;
  code?: string;
  actor?: import('./chat-message-attributions').MessageActor;
}
export interface SteeringInput {
  text: string;
  resourceIds: string[];
  mentions: Array<{ token?: string; kind?: string; path?: string; name?: string; chatId?: string; label?: string }>;
  collaborationTarget?: { userId?: string } | null;
}
export const validMessageId = (value: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export function steeringReasonText(reason?: string): string | undefined {
  if (!reason) return undefined;
  const messages: Record<string, string> = {
    NO_ACTIVE_TURN: '当前没有可插入的轮次，请等待对话开始或正常发送新消息',
    RUN_CHANGED: '当前轮次已变化，消息未插入，请确认后重新提交',
    AWAITING_USER: '请先回答当前问题或完成权限确认',
    INPUT_CLOSED: '当前对话正在收尾，消息未插入',
    UNSUPPORTED_CLI: '当前 CLI 不支持直接插入，请升级后重试',
    UNSUPPORTED: '当前 CLI 不支持直接插入，请升级后重试',
    UNSUPPORTED_RESOURCE: '当前 Agent 不支持插入这种附件，草稿已保留',
    UNSUPPORTED_COMMAND: '请通过普通命令入口执行命令或 Skill',
    ACK_TIMEOUT: '消息已提交，接收结果待确认，请勿重复发送',
    AGENT_RESTARTED: 'Agent 已重启，原消息是否接收仍待确认',
    MESSAGE_ID_CONFLICT: '该消息 ID 已被使用，请先核对原消息的接收状态',
    EXPECTED_RUN_ID_REQUIRED: '请刷新对话状态后重试',
  };
  return messages[reason.replace(/^Error:\s*/, '')] ?? reason;
}

function response(messageId: string, delivery: DeliveryStatus, runId?: string, error?: string): SteeringResponse {
  return { ok: delivery === 'accepted', status: delivery === 'accepted' ? 200 : delivery === 'rejected' ? 409 : 202, delivery, messageId, runId, error: steeringReasonText(error) };
}

function resultBody(dispatch: Awaited<ReturnType<typeof dispatchAction>>) {
  return (dispatch.body ?? {}) as { ok?: boolean; error?: string; result?: {
    delivery?: { status?: DeliveryStatus; messageId?: string; runId?: string; nativeMessageId?: string; reason?: string };
    steering?: { supported?: boolean; canSteer?: boolean; runId?: string; reason?: string };
  } };
}

async function context(ownerSsoId: string, chatId: string) {
  const chat = await getChatById(chatId);
  if (!chat || chat.owner_sso_id !== ownerSsoId) throw new Error('对话不存在或不可操作');
  if (chat.chat_kind === 'local-chat') (await import('../local-chats/access')).assertManagedChat(chat);
  const task = await getTaskForChatOwner(ownerSsoId, chat.task_id);
  if (!task) throw new Error('任务不存在');
  return { chat, task };
}

function targetPayload(chat: TaskChatRow) {
  const settings = chatSettings(chat.settings_json);
  return {
    taskId: chat.task_id, chatId: chat.chat_id, sessionId: chat.session_id,
    cwdRepo: chat.chat_kind === 'feature-chat' ? undefined : settings.cwdRepo,
    cwdPath: chat.chat_kind === 'feature-chat' ? '.' : settings.cwdPath ?? '.',
  };
}

export async function querySteeringCapability(ownerSsoId: string, chatId: string) {
  const { chat, task } = await context(ownerSsoId, chatId);
  if (chat.provider === 'antigravity' || chat.provider === 'pi' || chat.provider === 'dsh' || !chat.session_id) return { supported: false, canSteer: false, reason: '当前对话没有可插入的运行轮次' };
  const dispatch = await dispatchAction(task.agent_id, {
    type: providerAction(chat.provider), payload: { ...targetPayload(chat), operation: 'interaction-state' },
  }, { affectsCircuitBreaker: false });
  const body = resultBody(dispatch);
  return body.result?.steering ?? { supported: false, canSteer: false, reason: body.error ?? '当前 Agent 尚不支持直接插入，请升级 Agent' };
}

async function settle(row: ChatDeliveryRow, delivery: DeliveryStatus, error?: string, nativeMessageId?: string): Promise<SteeringResponse> {
  const saved = await settleChatDelivery({ ownerSsoId: row.owner_sso_id, chatId: row.chat_id, messageId: row.message_id, runId: row.run_id, status: delivery, error });
  const effective = saved?.status ?? delivery;
  if (effective === 'accepted') {
    // These are idempotent: a failed database response can be retried through status.
    const ids = typeof row.resource_ids_json === 'string' ? JSON.parse(row.resource_ids_json) as string[] : row.resource_ids_json;
    await markResourcesUsed(ids ?? []);
    await touchChatUserMessage(row.chat_id);
  }
  const actor = await import('./chat-message-attributions').then(({ messageActor }) => messageActor(row.chat_id, row.message_id)).catch(() => undefined);
  return { ...response(row.message_id, effective, row.run_id, effective === 'accepted' ? undefined : error), nativeMessageId, ...(actor ? { actor } : {}) };
}

/** Read-only reconciliation. Never resends an uncertain user message. */
export async function queryChatSteering(ownerSsoId: string, chatId: string, messageId: string): Promise<SteeringResponse> {
  if (!validMessageId(messageId)) return response(messageId, 'rejected', undefined, '无效的消息 ID');
  const row = await getChatDelivery(ownerSsoId, chatId, messageId);
  if (!row) return response(messageId, 'unknown', undefined, '未找到交付记录；请核对对话历史，不能确认未发送');
  if (row.status === 'accepted' || row.status === 'rejected') return settle(row, row.status, row.last_error ?? undefined);
  try {
    const { chat, task } = await context(ownerSsoId, chatId);
    const dispatch = await dispatchAction(task.agent_id, {
      type: providerAction(chat.provider),
      payload: { ...targetPayload(chat), operation: 'steer-status', messageId },
    }, { affectsCircuitBreaker: false });
    const body = resultBody(dispatch);
    const receipt = body.result?.delivery;
    if (receipt?.messageId === messageId && receipt.runId === row.run_id && receipt.status && ['accepted', 'pending', 'rejected', 'unknown'].includes(receipt.status)) {
      return settle(row, receipt.status, receipt.reason, receipt.nativeMessageId);
    }
    // A missing receipt may mean the dispatch is still in flight (especially a
    // reverse channel). Absence is not proof that it is safe to send again.
    return settle(row, 'unknown', body.error ?? '接收结果尚未确认，请稍后查询');
  } catch (error) {
    return settle(row, 'unknown', error instanceof Error ? error.message : String(error));
  }
}

/** Shared direct/queued entry; callers have already checked operator access. */
export async function steerChatMessage(input: {
  ownerSsoId: string; viewerSsoId: string; chatId: string; messageId: string;
  actorSsoId?: string; messageOrigin?: import('./chat-message-origin').MessageOriginReference; messageSource?: 'web' | 'cli'; sharedContinue?: boolean;
  expectedRunId?: string; sourceQueueId?: string; payload: SteeringInput;
}): Promise<SteeringResponse> {
  const { messageId, payload } = input;
  if (!validMessageId(messageId)) return response(messageId, 'rejected', undefined, '无效的消息 ID');
  if (payload.collaborationTarget?.userId) return response(messageId, 'rejected', undefined, '协同发起消息不能插入当前对话');
  if (payload.mentions.some((item) => item?.kind === 'devbox')) return response(messageId, 'rejected', undefined, 'DevBox 引用请正常发送或加入队列，暂不支持直接插入');
  if (pruneChatMentions(payload.text, payload.mentions).some((item) => item.kind === 'user')) return response(messageId, 'rejected', undefined, 'User 会话引用请正常发送或加入队列，暂不支持直接插入');
  if (pruneChatMentions(payload.text, payload.mentions).some((item) => item.kind === 'agent')) return response(messageId, 'rejected', undefined, 'Agent 引用请正常发送或加入队列，暂不支持直接插入');
  if (!payload.text.trim() && !payload.resourceIds.length) return response(messageId, 'rejected', undefined, '消息不能为空');
  let prepared: Awaited<ReturnType<typeof prepareSteering>>;
  try { prepared = await prepareSteering(input); }
  catch (error) { return response(messageId, 'rejected', undefined, error instanceof Error ? error.message : String(error)); }
  if ('response' in prepared) return prepared.response;
  const { chat, task, row, runId } = prepared;
  if (!row.created) {
    try { return await queryChatSteering(input.ownerSsoId, input.chatId, messageId); }
    catch (error) { return response(messageId, 'unknown', runId, error instanceof Error ? error.message : String(error)); }
  }
  let attempted = false;
  try {
    const resources = await resolveReadyResources(input.ownerSsoId, input.chatId, payload.resourceIds);
    const rawMentions = pruneChatMentions(payload.text, payload.mentions);
    assertNoSelfChatMention(payload.text, rawMentions, input.chatId);
    const targetIds = [...new Set(rawMentions.filter((m) => m.kind === 'chat').map((m) => String(m.chatId ?? '')).filter(Boolean))];
    const linked = targetIds.length ? await prepareLinkedChatMentions({
      viewerSsoId: input.viewerSsoId, sourceChatId: input.chatId, sourceTask: task, targetChatIds: targetIds,
    }) : [];
    const mentions = [...rawMentions.filter((m) => (m.kind === 'file' || m.kind === 'skill') && (!m.token || payload.text.includes(m.token))), ...linked];
    if (input.sharedContinue && !(await getChatById(input.chatId))?.allow_shared_continue) return settle(row, 'rejected', '分享续聊已关闭');
    await (await import('./chat-message-attributions')).recordMessageAttribution({
      chatId: input.chatId, messageId, actionId: row.attempt_id, actorSsoId: input.actorSsoId ?? input.viewerSsoId,
      origin: input.messageOrigin, source: input.messageSource ?? 'web', required: input.sharedContinue,
      content: { text: payload.text, resourceIds: payload.resourceIds, mentions: rawMentions },
    });
    if (input.sourceQueueId && input.messageSource === 'cli' && input.actorSsoId) {
      await (await import('./chat-operation-requests')).markChatQueueDispatchAttempt({
        actorSsoId: input.actorSsoId, chatId: input.chatId, messageId: input.sourceQueueId, actionId: row.attempt_id,
      });
    }
    attempted = true;
    const dispatch = await dispatchAction(task.agent_id, {
      type: providerAction(chat.provider),
      payload: { ...targetPayload(chat), operation: 'steer', expectedRunId: runId,
        messageId, clientUserMessageId: messageId, text: payload.text, mentions,
        resources: resources.map((r) => ({ resourceId: r.resourceId, kind: r.kind })),
      },
    }, { actionId: row.attempt_id, timeoutMs: 8_000 });
    if (dispatch.notDispatched === true) return settle(row, 'rejected', resultBody(dispatch).error ?? '消息尚未派发，请稍后重试');
    const body = resultBody(dispatch);
    const receipt = body.result?.delivery;
    if (receipt?.messageId === messageId && receipt.runId === runId && receipt.status && ['accepted', 'pending', 'rejected', 'unknown'].includes(receipt.status)) {
      return settle(row, receipt.status, receipt.reason ?? body.error, receipt.nativeMessageId);
    }
    // Transport-level non-2xx isn't sufficient evidence of rejection. Only a
    // structured provider receipt can make that guarantee after dispatch.
    return settle(row, 'unknown', body.error ?? '消息已提交，接收结果待确认');
  } catch (error) {
    if (error instanceof ChatMentionValidationError) {
      const result = await settle(row, 'rejected', error.message);
      return { ...result, code: error.code, status: error.status };
    }
    return settle(row, attempted ? 'unknown' : 'rejected', error instanceof Error ? error.message : String(error));
  }
}

async function prepareSteering(input: Parameters<typeof steerChatMessage>[0]): Promise<
  { response: SteeringResponse } | {
    chat: TaskChatRow; task: NonNullable<Awaited<ReturnType<typeof getTaskForChatOwner>>>;
    row: ChatDeliveryRow & { created: boolean }; runId: string;
  }
> {
  const { messageId, payload } = input;
  const { chat, task } = await context(input.ownerSsoId, input.chatId);
  if (chat.provider === 'antigravity' || chat.provider === 'pi' || chat.provider === 'dsh' || !chat.session_id) return { response: response(messageId, 'rejected', undefined, '当前对话没有可插入的运行轮次') };
  if (chat.provider === 'codex' ? isCodexPlatformCommand(payload.text) : /^\s*\//.test(payload.text)) {
    return { response: response(messageId, 'rejected', undefined, '请通过普通命令入口执行平台命令') };
  }
  // Old Codex queue clients did not carry a target. Freeze it before resource
  // downloads; the Agent must compare it again immediately before writing.
  let runId = input.expectedRunId;
  if (!runId) {
    const capability = await querySteeringCapability(input.ownerSsoId, input.chatId);
    if (!capability.canSteer || !capability.runId) return { response: response(messageId, 'rejected', undefined, capability.reason ?? '当前不可插入') };
    runId = capability.runId;
  }
  const payloadHash = createHash('sha256').update(JSON.stringify({
    text: payload.text, resourceIds: payload.resourceIds, mentions: payload.mentions,
    sourceQueueId: input.sourceQueueId ?? null,
  })).digest('hex');
  const row = await reserveChatDelivery({
    ownerSsoId: input.ownerSsoId, chatId: input.chatId, taskId: task.task_id,
    messageId, runId, payloadHash, sourceQueueId: input.sourceQueueId, resourceIds: payload.resourceIds,
    temporaryChat: chat.chat_kind === 'temporary-chat',
  });
  return { chat, task, row, runId };
}

/** Reliable Agent callback can settle the ledger even after the HTTP timed out. */
export async function acceptChatSteeringCallback(agentId: string | undefined, payload: Record<string, unknown>): Promise<void> {
  const chatId = typeof payload.chatId === 'string' ? payload.chatId : '';
  const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
  if (!chatId || !validMessageId(messageId)) throw new Error('Invalid message receipt');
  const chat = await getChatById(chatId);
  if (!chat) return;
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!agentId || task?.agent_id !== agentId) throw new Error('Message receipt Agent mismatch');
  const row = await getChatDelivery(chat.owner_sso_id, chatId, messageId);
  if (!row || payload.runId !== row.run_id) return;
  await settle(row, 'accepted');
}
