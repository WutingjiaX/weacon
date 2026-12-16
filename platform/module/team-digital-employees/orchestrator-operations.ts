import 'server-only';

import { createHash } from 'node:crypto';
import type { SessionIdentity } from '../auth';
import { dispatchAction } from '../agents/registry';
import { queryOneWeaconRow } from '../rds';
import { ensureChatMessageOriginsSchema, ensureChatSharingSchema } from '../rds/schema';
import { requireTaskChatProvider } from '../tasks/chat-cli-creation';
import { executeChatCliOperation, validateChatCliInput } from '../tasks/chat-cli-operations';
import { insertChatCreationLink, isChatTreeDeletionActive } from '../tasks/chat-creation-links';
import { chatOperationReceipt, assertChatCreationRequest, chatOperationRequestKey, ChatOperationRequestConflict,
  commitChatCreation, getChatOperationRequest } from '../tasks/chat-operation-requests';
import { parseTaskChatTitle, recordTaskChatCreation, withReadyChatTask } from '../tasks/create-task-chat';
import { isChatProvider, type ChatProvider } from '../tasks/providers';
import { createChat, type TaskRow } from '../tasks/registry';
import {
  grantCreatedChat, listDispatchTasks, listOrchestratorDevices, OrchestratorAccessError, requireCurrentOrchestrator,
  requireDispatchTask, requireOrchestratorQueueReady, resolveOrchestratorChat, type OrchestratorSource,
} from './orchestrator-access';
import { searchOrchestratorChats } from './orchestrator-search';
import { listOrchestratorAgents, planAgentApproval } from './orchestrator-agent-access';
import { listOrcaTargets, orcaDisplay, readOrcaReceipt } from '../orca/dispatch';
import { getApprovedChatOperation, orchestratorAgentApprovalReceipt, orchestratorApprovalReceipt, readOrchestratorApproval,
  submitOrcaApproval, submitOrchestratorAgentApproval, submitOrchestratorApproval } from './orchestrator-approvals';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MANIFEST_LIMIT = 32 * 1024;
const PAGE_SIZE = 16;

export function orchestratorId(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new OrchestratorAccessError('无效的资源 ID', 400);
  return value;
}

function requestId(value: unknown) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new OrchestratorAccessError('requestId 必须为 UUID', 400);
  return value.toLowerCase();
}

function cursor(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 100_000) {
    throw new OrchestratorAccessError('无效的分页游标', 400);
  }
  return value;
}

async function describeDevice(device: Awaited<ReturnType<typeof listOrchestratorDevices>>[number]) {
  const path = '~/.dot.md';
  const base = { devboxId: device.agentId, name: device.name, ownerName: device.ownerName,
    status: device.status, canDispatch: Boolean(device.revision) };
  if (device.status === 'offline') return { ...base, descriptionStatus: 'offline' };
  try {
    const response = await dispatchAction(device.agentId, {
      type: 'file-read',
      payload: { path, allowedRoot: '~', encoding: 'base64', offset: 0, length: MANIFEST_LIMIT },
    }, { timeoutMs: 2_500, persist: false, affectsCircuitBreaker: false });
    const body = response.body as { ok?: boolean; error?: string; result?: {
      exists?: boolean; kind?: string; size?: number; dataBase64?: string; eof?: boolean;
    } } | null;
    if (body?.result?.exists === false || body?.error?.includes('ENOENT')) return { ...base, descriptionStatus: 'missing' };
    if (!response.ok || body?.ok !== true) return { ...base, descriptionStatus: response.status === 504 ? 'timeout' : 'unavailable' };
    const content = body.result;
    if (content?.kind !== 'file' || !Number.isSafeInteger(content.size)) return { ...base, descriptionStatus: 'invalid' };
    if (content.size! > MANIFEST_LIMIT || content.eof === false) return { ...base, descriptionStatus: 'too-large' };
    if (typeof content.dataBase64 !== 'string' || content.dataBase64.length > Math.ceil(MANIFEST_LIMIT / 3) * 4 || !content.eof) {
      return { ...base, descriptionStatus: 'unavailable' };
    }
    const bytes = Buffer.from(content.dataBase64, 'base64');
    if (bytes.length !== content.size || bytes.includes(0)) return { ...base, descriptionStatus: 'invalid' };
    const description = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ...base, descriptionStatus: 'ready', description, descriptionPath: path };
  } catch {
    return { ...base, descriptionStatus: 'unavailable' };
  }
}

async function discover(source: OrchestratorSource, offset: number) {
  const devices = await listOrchestratorDevices(source.teamId);
  const page = devices.slice(offset, offset + PAGE_SIZE);
  const results: Awaited<ReturnType<typeof describeDevice>>[] = [];
  for (let i = 0; i < page.length; i += 4) {
    await requireCurrentOrchestrator(source);
    results.push(...await Promise.all(page.slice(i, i + 4).map(describeDevice)));
  }
  await requireCurrentOrchestrator(source);
  const current = new Set((await listOrchestratorDevices(source.teamId)).map((device) =>
    JSON.stringify([device.agentId, device.slot, device.owner, device.memberId])));
  return { ok: true, teamId: source.teamId,
    devboxes: results.filter((_, index) => {
      const device = page[index];
      return current.has(JSON.stringify([device.agentId, device.slot, device.owner, device.memberId]));
    }), nextCursor: offset + page.length < devices.length ? offset + page.length : null };
}

async function createWorkerChat(source: OrchestratorSource, input: Record<string, unknown>) {
  const taskId = orchestratorId(input.taskId);
  const devboxId = orchestratorId(input.devboxId);
  const id = requestId(input.requestId);
  if (await readOrchestratorApproval(source, id)) throw new ChatOperationRequestConflict('requestId 已用于派单审批');
  if (!isChatProvider(input.provider)) throw new OrchestratorAccessError('需要有效的目标 Provider', 400);
  const provider: ChatProvider = input.provider;
  const title = parseTaskChatTitle(input.title);
  const task = await queryOneWeaconRow<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? AND agent_id = ?', [taskId, devboxId]);
  if (!task) throw new OrchestratorAccessError('目标 Task 已不可用', 404);
  await requireDispatchTask(source.teamId, task);
  await ensureChatSharingSchema();
  const inputHash = createHash('sha256').update(JSON.stringify([source.teamId, source.chatId, taskId, devboxId, provider, title])).digest('hex');
  const reservation = { actorSsoId: source.actorSsoId, requestId: id, agentId: source.agentId, inputHash,
    orchestratorTeamId: source.teamId };
  const existing = await getChatOperationRequest(source.actorSsoId, id);
  if (existing) {
    assertChatCreationRequest(existing, reservation);
    await resolveOrchestratorChat(source, existing.chat_id);
    return chatOperationReceipt(existing);
  }
  await requireTaskChatProvider(devboxId, provider);
  const result = await withReadyChatTask(task, (tx, sourceTask) => commitChatCreation(reservation, tx, async (chatId) => {
    await requireCurrentOrchestrator(source, tx);
    const locked = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ?', [taskId]);
    if (!locked || (source.kind !== 'host' && !sourceTask)) throw new OrchestratorAccessError('Task 已不可用', 409);
    const sharedDevice = await requireDispatchTask(source.teamId, locked, tx);
    await createChat({ chatId, taskId, provider, title, ownerSsoId: locked.owner_sso_id }, tx);
    await grantCreatedChat(tx, source.teamId, taskId, chatId, locked.owner_sso_id, sharedDevice.memberId);
    if (source.kind !== 'host') await insertChatCreationLink(tx, {
      sourceChatId: source.chatId, targetChatId: chatId, creationKind: 'cli_create',
      requestKey: chatOperationRequestKey(source.actorSsoId, id),
    });
    return { teamId: source.teamId, taskId, devboxId, provider, chatUrl: `/tasks?task=${taskId}&chat=${chatId}` };
  }), source.taskId);
  if (typeof result.body.chatId === 'string') {
    await requireCurrentOrchestrator(source);
    await resolveOrchestratorChat(source, result.body.chatId);
    await recordTaskChatCreation(source.actorSsoId, result.body.chatId, taskId, provider);
  }
  return result;
}

export async function executeOrchestratorOperation(source: OrchestratorSource, actor: SessionIdentity, input: Record<string, unknown>) {
  await requireCurrentOrchestrator(source);
  const operation = input.operation;
  if (operation === 'dispatch-orca') {
    requireOrchestratorQueueReady();
    const { botId, text, requirementId, fromRequestId } = input;
    if (typeof botId !== 'string' || !/^[a-f0-9]{64}$/.test(botId)) throw new OrchestratorAccessError('请选择注册的 Orca Bot', 400);
    if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.byteLength(text) > 30000) {
      throw new OrchestratorAccessError('请提供不超过 30000 字节的派单正文', 400);
    }
    if (requirementId !== undefined && (typeof requirementId !== 'number' || !Number.isSafeInteger(requirementId) || requirementId < 1)) {
      throw new OrchestratorAccessError('需要有效的需求 ID', 400);
    }
    return submitOrcaApproval(source, requestId(input.requestId), botId, text, requirementId,
      fromRequestId === undefined ? undefined : requestId(fromRequestId));
  }
  const preview = operation === 'plan-agent';
  const planned = operation === 'dispatch-agent-planned';
  const reuseTask = operation === 'dispatch-agent-task' ||
    ((preview || planned) && (input.taskId !== undefined || input.fromRequestId !== undefined));
  if (planned ? typeof input.approvalVersion !== 'string' || !/^[a-f0-9]{64}$/.test(input.approvalVersion)
    : input.approvalVersion !== undefined) {
    throw new OrchestratorAccessError('请使用 plan-agent 返回的审批版本', 400);
  }
  if (input.requirementId !== undefined && operation !== 'dispatch-agent-requirement' && !reuseTask && !preview && !planned) {
    throw new OrchestratorAccessError('需求关联必须使用支持需求的派单操作', 400);
  }
  if (operation === 'requirement-list' || operation === 'requirement-create' || operation === 'requirement-create-from-url') {
    const { operateWorkspace } = await import('../tasks/workspace-cli');
    if (actor.ssoId !== source.actorSsoId) throw new OrchestratorAccessError('需求操作身份与来源不一致');
    const body = await operateWorkspace(actor, source.agentId, { ...input, teamId: source.teamId },
      tx => requireCurrentOrchestrator(source, tx));
    return { statusCode: 200, body };
  }
  if (operation === 'list') return { statusCode: 200, body: await discover(source, cursor(input.cursor)) };
  if (operation === 'agents') {
    const after = input.cursor ?? 0;
    if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) throw new OrchestratorAccessError('无效的分页游标', 400);
    const directory = await listOrchestratorAgents(source, after);
    const orcaBots = after === 0 ? await listOrcaTargets(source) : [];
    return { statusCode: 200, body: { ...directory, orcaBots } };
  }
  if (preview || planned || operation === 'dispatch-agent' || operation === 'dispatch-agent-targeted' || operation === 'dispatch-agent-requirement' || reuseTask) {
    requireOrchestratorQueueReady();
    const { agentConfigId, text } = input;
    if (typeof agentConfigId !== 'number' || !Number.isSafeInteger(agentConfigId) || agentConfigId < 1) {
      throw new OrchestratorAccessError('请选择已分享的 Agent', 400);
    }
    let requirementId: number | undefined;
    if (operation === 'dispatch-agent-requirement' || reuseTask || input.requirementId !== undefined) {
      if (typeof input.requirementId !== 'number' || !Number.isSafeInteger(input.requirementId) || input.requirementId < 1) {
        throw new OrchestratorAccessError('需要有效的需求 ID', 400);
      }
      requirementId = input.requirementId;
    }
    const parentChatId = input.parentChatId === undefined ? undefined : orchestratorId(input.parentChatId);
    let device;
    if (input.devboxId !== undefined || input.targetVersion !== undefined) {
      if (typeof input.targetVersion !== 'string' || !/^[a-f0-9]{64}$/.test(input.targetVersion)) {
        throw new OrchestratorAccessError('请同时指定 agents 返回的 DevBox 与目标版本', 400);
      }
      device = { devboxId: orchestratorId(input.devboxId), targetVersion: input.targetVersion };
    }
    if (operation === 'dispatch-agent-targeted' && !parentChatId && !device) {
      throw new OrchestratorAccessError('请指定派单目标或总 Chat', 400);
    }
    const taskId = input.taskId === undefined ? undefined : orchestratorId(input.taskId);
    const fromRequestId = input.fromRequestId === undefined ? undefined : requestId(input.fromRequestId);
    if (reuseTask !== Boolean(taskId || fromRequestId)) {
      throw new OrchestratorAccessError('复用工作区必须使用指定 Task 或原派单请求的操作', 400);
    }
    const selection = { parentChatId, device, requirementId, taskId, fromRequestId };
    if (preview) {
      const plan = await planAgentApproval(source, agentConfigId, selection);
      return { statusCode: 200, body: plan.preview };
    }
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 30_000) {
      throw new OrchestratorAccessError('请输入派单正文，正文需符合飞书审批卡片容量', 400);
    }
    return submitOrchestratorAgentApproval(source, requestId(input.requestId), agentConfigId, text, selection,
      actor.ssoId === source.actorSsoId ? actor.username : undefined, input.approvalVersion as string | undefined);
  }
  if (operation === 'targets') {
    const devboxId = orchestratorId(input.devboxId);
    const tasks = await listDispatchTasks(source.teamId, devboxId);
    await requireCurrentOrchestrator(source);
    return { statusCode: 200, body: { ok: true, devboxId, tasks } };
  }
  if (operation === 'create') return createWorkerChat(source, input);
  if (operation === 'search') {
    if (typeof input.query !== 'string' || !input.query.trim() || [...input.query].length > 200 || /[\x00-\x1f\x7f]/.test(input.query)) {
      throw new OrchestratorAccessError('请输入不超过 200 字的查询词', 400);
    }
    return { statusCode: 200, body: await searchOrchestratorChats(source, orchestratorId(input.devboxId), input.query, input.cursor) };
  }
  if (operation !== 'send' && operation !== 'receipt' && operation !== 'inspect') {
    throw new OrchestratorAccessError('未知 Orchestrator 操作', 400);
  }
  let chatId = input.chatId;
  if (operation === 'receipt') {
    const id = requestId(input.requestId);
    const approval = await readOrchestratorApproval(source, id, chatId);
    if (approval && orcaDisplay(approval)) return readOrcaReceipt(approval);
    if (approval?.agent_config_id != null) return orchestratorAgentApprovalReceipt(approval);
    const dispatchStarted = approval && (approval.status === 'approved' || approval.status === 'sent');
    const row = approval ? dispatchStarted && await getApprovedChatOperation(approval)
      : await getChatOperationRequest(source.actorSsoId, id);
    if (approval && !row && approval.status !== 'sent') return orchestratorApprovalReceipt(approval);
    if (!row || Number(row.orchestrator_team_id) !== source.teamId || row.agent_id !== source.agentId
      || (chatId !== undefined && chatId !== row.chat_id)) throw new OrchestratorAccessError('找不到请求回执', 404);
    await resolveOrchestratorChat(source, row.chat_id);
    if (row.operation === 'create') return chatOperationReceipt(row);
    chatId = row.chat_id;
  }
  if (operation === 'send') {
    requireOrchestratorQueueReady();
    await ensureChatMessageOriginsSchema();
  }
  const request = validateChatCliInput({
    agentId: source.agentId, operation, chatId: orchestratorId(chatId),
    ...(operation === 'send' ? { text: input.text } : {}),
    ...(operation !== 'inspect' ? { requestId: requestId(input.requestId) } : {}),
    ...(source.kind !== 'host' ? { sourceContext: { taskId: source.taskId, chatId: source.chatId, provider: source.provider } } : {}),
  });
  if (operation === 'send') {
    if (request.chatId === source.chatId) throw new OrchestratorAccessError('Orchestrator 不支持该目标');
    const target = await resolveOrchestratorChat(source, request.chatId!);
    if (target.device.agentId !== source.agentId) {
      return submitOrchestratorApproval(target, request.requestId!, request.text!);
    }
    if (await readOrchestratorApproval(source, request.requestId!)) {
      throw new ChatOperationRequestConflict('requestId 已用于派单审批');
    }
  }
  return executeChatCliOperation(request, actor, source);
}
