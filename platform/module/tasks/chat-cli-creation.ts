import 'server-only';
import { createHash } from 'node:crypto';
import type { SessionIdentity } from '../auth';
import { requireAgentConfigChatActor } from '../agent-configs/cli-identity';
import { dispatchAction } from '../agents/registry';
import { chatCreationLinksSchemaAvailable } from '../rds/schema';
import { insertDirectAgentChat, requireAgentChatDevice, requireAgentChatSchema, resolveAgentChatTargetMetadata,
  type AgentChatTarget } from './agent-chats';
import { isChatProvider, type ChatProvider } from './providers';
import { createChat, getChat, getChatById, getTaskForChatOwner, type TaskChatRow, type TaskRow } from './registry';
import { CHAT_CREATION_TARGET_ID, listChatCreationDevboxes, listChatCreationTasks } from './chat-creation-targets';
import { insertChatCreationLink, isChatTreeDeletionActive } from './chat-creation-links';
import { verifiedSourceMessageId } from './chat-message-attributions';
import { authorizeTaskChatTarget, canCreateTaskChat, parseTaskChatCreation, parseTaskChatTitle, recordTaskChatCreation,
  TaskChatCreationError, withReadyChatTask } from './create-task-chat';
import { assertChatCreationRequest, chatOperationReceipt, chatOperationRequestKey, commitChatCreation, getChatOperationRequest,
  type ChatOperationRequestRow, type ChatOperationResult } from './chat-operation-requests';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
interface SourceContext { taskId: string; chatId: string; provider: ChatProvider; turn?: { actionId: string; messageId: string } }
interface Caller { agentId: string; sourceContext?: SourceContext }
type CreationInput = Caller & (
  { operation: 'targets'; devboxId?: string }
  | ({ operation: 'create'; taskId: string; devboxId?: string; title?: string; requestId: string }
    & ({ provider: ChatProvider; agentRef?: never } | { agentRef: AgentChatTarget; provider?: never }))
  | { operation: 'create-receipt'; requestId: string }
);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TaskChatCreationError('invalid chat creation request', 400);
  return value as Record<string, unknown>;
}

function id(value: unknown): value is string { return typeof value === 'string' && CHAT_CREATION_TARGET_ID.test(value); }

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function parseAgentChatRef(value: unknown): AgentChatTarget {
  const ref = record(value);
  const { scope, agentId, teamId } = ref;
  if (Object.keys(ref).some(key => !['scope', 'agentId', 'teamId'].includes(key)) || !positiveId(agentId)) {
    throw new TaskChatCreationError('invalid chat Agent reference', 400);
  }
  if (scope === 'personal' && teamId === undefined) return { scope, agentId };
  if (scope === 'team' && positiveId(teamId)) return { scope, agentId, teamId };
  throw new TaskChatCreationError('invalid chat Agent reference', 400);
}

export function isChatCreationRequest(value: unknown): boolean {
  const operation = value && typeof value === 'object' ? (value as Record<string, unknown>).operation : undefined;
  return operation === 'create' || operation === 'targets' || operation === 'create-receipt';
}

export function validateChatCreationRequest(value: unknown): CreationInput {
  const input = record(value);
  const { operation, agentId, devboxId, requestId, sourceContext: context, sourceTurn } = input;
  if (!id(agentId)) throw new TaskChatCreationError('invalid source DevBox ID', 400);
  if (context !== undefined && sourceTurn !== undefined) throw new TaskChatCreationError('multiple source contexts', 403);
  let sourceContext: SourceContext | undefined;
  if (context !== undefined || sourceTurn !== undefined) {
    const { taskId, chatId, provider, ...rest } = record(context === undefined ? sourceTurn : context);
    if (!id(taskId) || !id(chatId) || !isChatProvider(provider)) {
      throw new TaskChatCreationError('invalid source chat context', 403);
    }
    sourceContext = { taskId, chatId, provider };
    if (sourceTurn !== undefined) {
      if (Object.keys(rest).length !== 2 || !id(rest.actionId) || !id(rest.messageId)) {
        throw new TaskChatCreationError('invalid source chat context', 403);
      }
      sourceContext.turn = { actionId: rest.actionId, messageId: rest.messageId };
    } else if (Object.keys(rest).length !== 0) {
      throw new TaskChatCreationError('invalid source chat context', 403);
    }
  }
  const manyFields = ['operation', 'agentId', 'sourceContext', 'sourceTurn'];
  const possibleFields = operation === 'create' ? ['taskId', 'devboxId', 'requestId', 'provider', 'agentRef', 'title']
    : operation === 'targets' ? ['devboxId'] : ['requestId'];
  if (Object.keys(input).some(key => !manyFields.includes(key) && !possibleFields.includes(key))) {
    throw new TaskChatCreationError('unknown chat creation field', 400);
  }
  if (devboxId !== undefined && !id(devboxId)) throw new TaskChatCreationError('invalid target DevBox ID', 400);
  if (operation === 'targets') return { operation, agentId, sourceContext, devboxId };
  if (typeof requestId !== 'string' || !UUID.test(requestId)) throw new TaskChatCreationError('requestId must be a UUID', 400);
  if (operation === 'create-receipt') return { operation, agentId, sourceContext, requestId: requestId.toLowerCase() };
  if (operation !== 'create' || !id(input.taskId)) throw new TaskChatCreationError('invalid target Task ID', 400);
  const target = { operation, agentId, sourceContext, taskId: input.taskId, devboxId, requestId: requestId.toLowerCase() } as const;
  if ('agentRef' in input) {
    if ('provider' in input) throw new TaskChatCreationError('provider and agentRef are mutually exclusive', 400);
    return { ...target, agentRef: parseAgentChatRef(input.agentRef), title: parseTaskChatTitle(input.title) };
  }
  return { ...target, ...parseTaskChatCreation(input.provider, input.title) };
}

function requireCreationSourceChat(chat: TaskChatRow | null, source: SourceContext): TaskChatRow {
  if (!chat || chat.task_id !== source.taskId || chat.provider !== source.provider
    || chat.chat_kind === 'local-chat' || chat.chat_kind === 'temporary-chat') {
    throw new TaskChatCreationError('来源 Chat 与 Task 上下文不匹配或不支持创建对话', 403);
  }
  return chat;
}

function requireCreationSourceTask(task: TaskRow | null, agentId: string): void {
  if (!task || task.agent_id !== agentId || task.archived_at || task.status === 'deleting') {
    throw new TaskChatCreationError('当前 Chat 与来源 DevBox 不匹配或已停用', 403);
  }
}

async function validateCreationSource({ agentId, sourceContext }: Caller) {
  if (!sourceContext) return;
  const chat = requireCreationSourceChat(await getChatById(sourceContext.chatId), sourceContext);
  requireCreationSourceTask(await getTaskForChatOwner(chat.owner_sso_id, sourceContext.taskId), agentId);
}

async function listTargets(identity: SessionIdentity, devboxId?: string): Promise<ChatOperationResult> {
  const devboxes = await listChatCreationDevboxes(identity, devboxId);
  const tasks = await listChatCreationTasks(identity, devboxes.map(devbox => devbox.devboxId));
  const tasksByDevbox = new Map<string, Array<{ taskId: string; name: string }>>();
  for (const task of tasks) {
    const items = tasksByDevbox.get(task.devboxId) ?? [];
    items.push({ taskId: task.taskId, name: task.name });
    tasksByDevbox.set(task.devboxId, items);
  }
  return { statusCode: 200, body: { ok: true, devboxes: devboxes.map(devbox => ({
    ...devbox, tasks: tasksByDevbox.get(devbox.devboxId) ?? [],
  })) } };
}

async function readCreationReceipt(row: ChatOperationRequestRow, caller: Caller, identity: SessionIdentity): Promise<ChatOperationResult> {
  if (row.agent_id !== caller.agentId || row.operation !== 'create') throw new TaskChatCreationError('creation receipt not found', 404);
  const result = chatOperationReceipt(row);
  if (result.body.agentRef && caller.sourceContext) {
    await requireAgentConfigChatActor(identity, caller.agentId, caller.sourceContext);
  }
  const taskId = result.body.taskId;
  if (!id(taskId)) throw new Error('Invalid Chat creation receipt');
  await authorizeTaskChatTarget(identity, taskId);
  const chat = await getChat(identity.ssoId, row.chat_id);
  if (!chat || chat.task_id !== taskId) throw new TaskChatCreationError('创建的 Chat 已不存在', 410);
  return result;
}

export async function requireTaskChatProvider(devboxId: string, provider: ChatProvider): Promise<void> {
  const probe = await dispatchAction(devboxId, { type: 'aiagent-capabilities' }, {
    persist: false, affectsCircuitBreaker: false, timeoutMs: 10_000,
  });
  const capabilities = probe.body as { ok?: boolean; result?: { providers?: Partial<Record<ChatProvider, { available?: boolean }>> } } | null;
  if (!probe.ok || capabilities?.ok !== true) throw new TaskChatCreationError('无法确认目标 DevBox 的 AI Agent 能力', 503);
  if (capabilities.result?.providers?.[provider]?.available !== true) {
    throw new TaskChatCreationError(`目标 DevBox 不支持 ${provider}`, 409);
  }
}

async function prepareChatCreation(devboxId: string, input: Extract<CreationInput, { operation: 'create' }>, identity: SessionIdentity) {
  if (input.agentRef) {
    await requireAgentChatSchema();
    const candidate = await resolveAgentChatTargetMetadata(identity, input.agentRef, false);
    await requireAgentChatDevice(devboxId, [candidate.defaultProvider]);
    return { candidate, agentRef: input.agentRef };
  }
  await requireTaskChatProvider(devboxId, input.provider);
  return { provider: input.provider };
}

export async function executeChatCreation(input: CreationInput, identity: SessionIdentity): Promise<ChatOperationResult> {
  await validateCreationSource(input);
  if (input.operation === 'targets') return listTargets(identity, input.devboxId);
  const { requestId, agentId } = input;
  const existing = await getChatOperationRequest(identity.ssoId, requestId);
  if (input.operation === 'create-receipt') {
    if (!existing) throw new TaskChatCreationError('creation receipt not found', 404);
    return readCreationReceipt(existing, input, identity);
  }
  const { taskId, devboxId, agentRef, provider, title, sourceContext: source } = input;
  const task = await authorizeTaskChatTarget(identity, taskId);
  if (devboxId && devboxId !== task.agent_id) throw new TaskChatCreationError('目标 Task 不属于指定 DevBox', 409);
  const inputHash = createHash('sha256').update(JSON.stringify([taskId, task.agent_id, agentRef ?? provider, title ?? null,
    source?.chatId ?? null])).digest('hex');
  const reservation = { actorSsoId: identity.ssoId, agentId, requestId, inputHash };
  if (existing) {
    assertChatCreationRequest(existing, reservation);
    return readCreationReceipt(existing, input, identity);
  }
  if (!canCreateTaskChat(task)) throw new TaskChatCreationError('任务未就绪、已归档或正在删除，不可创建对话', 409);
  if (agentRef && source) {
    await requireAgentConfigChatActor(identity, agentId, source);
    if (!await chatCreationLinksSchemaAvailable()) {
      throw new TaskChatCreationError('记录 Agent 对话调用链需要 Weacon schema migration 079', 503);
    }
  }
  const target = await prepareChatCreation(task.agent_id, input, identity);
  // The probe crosses a machine boundary. Check permissions again before the local write.
  await validateCreationSource(input);
  await authorizeTaskChatTarget(identity, taskId);
  const result = await withReadyChatTask(task, (transaction, sourceTask) => commitChatCreation(reservation, transaction, async chatId => {
    if (source) {
      requireCreationSourceTask(sourceTask, agentId);
      const sourceChat = requireCreationSourceChat(await transaction.queryOne<TaskChatRow>(
        'SELECT * FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [source.chatId],
      ), source);
      if (isChatTreeDeletionActive(sourceChat.settings_json)) throw new TaskChatCreationError('来源对话正在删除', 409);
      if (agentRef) await requireAgentConfigChatActor(identity, agentId, source, transaction);
    }
    let selectedProvider: ChatProvider;
    const requestKey = chatOperationRequestKey(identity.ssoId, requestId);
    if (target.agentRef) {
      const config = await resolveAgentChatTargetMetadata(identity, target.agentRef, false, transaction);
      if (config.globalId !== target.candidate.globalId || config.defaultProvider !== target.candidate.defaultProvider) {
        throw new TaskChatCreationError('Agent 配置或默认 AI Agent 已变更，请重试', 409);
      }
      await insertDirectAgentChat(transaction, { chatId, taskId, actorSsoId: identity.ssoId, title, config, requestKey, inputHash });
      selectedProvider = config.defaultProvider;
    } else {
      selectedProvider = target.provider;
      await createChat({ chatId, taskId, ownerSsoId: identity.ssoId, provider: selectedProvider, title }, transaction);
    }
    if (source) {
      const sourceMessageId = await verifiedSourceMessageId(source.turn && { chatId: source.chatId, ...source.turn }, transaction);
      await insertChatCreationLink(transaction, {
        sourceChatId: source.chatId, targetChatId: chatId, creationKind: 'cli_create', sourceMessageId,
        requestKey,
      });
    }
    return { taskId, devboxId: task.agent_id, provider: selectedProvider, ...(agentRef && { agentRef }) };
  }), source?.taskId);
  if (isChatProvider(result.body.provider)) {
    await recordTaskChatCreation(identity.ssoId, String(result.body.chatId), taskId, result.body.provider);
  }
  return result;
}
