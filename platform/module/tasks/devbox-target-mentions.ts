import 'server-only';
import { createHash } from 'node:crypto';
import { buildDevboxTargetsPrompt, devboxMentionRange } from '../../app/lib/chatDevboxTarget.mjs';
import type { ChatMention } from '../../app/lib/chatMentions.mjs';
import { DevboxAccessError, requireDevboxUse } from '../agents/access';
import { getAgent } from '../agents/registry';
import type { SessionIdentity } from '../auth';
import { CHAT_CREATION_TARGET_ID, chatCreationDevboxName, listChatCreationDevboxes, listChatCreationTasks } from './chat-creation-targets';
import { canCreateTaskChat } from './create-task-chat';
import { getChatForOperator, getTaskForChatOwner, getTaskForViewer, type TaskChatRow, type TaskRow } from './registry';

const PAGE_SIZE = 50;
const CURSOR = /^[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_-]{1,64})?$/;

export class DevboxTargetError extends Error {
  readonly code = 'DEVBOX_TARGET';
  constructor(message: string, readonly status: number) { super(message); }
}

type DevboxSelection = { kind: 'devbox'; token: string; devboxId: string; taskId?: string };
type DevboxTarget = DevboxSelection & { label: string; devboxName: string; taskName?: string };

function validTargetId(value: unknown): value is string {
  return typeof value === 'string' && CHAT_CREATION_TARGET_ID.test(value);
}

function readDevboxSelections(text: string, mentions: ChatMention[]): DevboxSelection[] {
  const tokens = new Set<string>();
  return mentions.filter(item => item?.kind === 'devbox').map(target => {
    if (!target.token || tokens.has(target.token) || !validTargetId(target.devboxId)
      || target.taskId !== undefined && !validTargetId(target.taskId) || !devboxMentionRange(text, target)) {
      throw new DevboxTargetError('请重新选择有效的 DevBox 或 Task 引用', 400);
    }
    tokens.add(target.token);
    return { kind: 'devbox', token: target.token, devboxId: target.devboxId, ...(target.taskId ? { taskId: target.taskId } : {}) };
  });
}

export function assertDevboxTargetSendMode(mentions: ChatMention[], messageSource?: 'web' | 'cli') {
  if (mentions.some(item => item?.kind === 'agent')) {
    throw new DevboxTargetError('DevBox 和 Agent 引用请分开发送', 409);
  }
  if (messageSource !== 'web') throw new DevboxTargetError('请从本人网页对话发送 DevBox 引用', 403);
}

async function requireDevboxTargetSource(identity: SessionIdentity, chat: TaskChatRow, task: TaskRow) {
  if (chat.owner_sso_id !== identity.ssoId || chat.task_id !== task.task_id
    || chat.chat_kind === 'local-chat' || chat.chat_kind === 'temporary-chat'
    || task.archived_at || task.status === 'deleting' || task.status === 'delete_failed') {
    throw new DevboxTargetError('当前对话无法使用 DevBox 引用', 403);
  }
  const agent = await getAgent(task.agent_id);
  if (agent?.owner_sso_id !== identity.ssoId) {
    throw new DevboxTargetError('仅来源 DevBox 的绑定账号可在本人对话中使用 DevBox 引用', 403);
  }
}

// Keep the original receipt for single-target messages, including retries of existing queue entries.
function createRequestId(chatId: string, messageId: string, token?: string) {
  const key = token ? ['weacon-devbox-target-create-v2', chatId, messageId, token] : ['weacon-devbox-target-create-v1', chatId, messageId];
  const bytes = createHash('sha256').update(JSON.stringify(key)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export async function prepareDevboxTargetTurn({ identity, chat, task, text, mentions, messageId, queuedSnapshots }: {
  identity: SessionIdentity;
  chat: TaskChatRow;
  task: TaskRow;
  text: string;
  mentions: ChatMention[];
  messageId: string;
  queuedSnapshots?: Array<ChatMention & { devboxName?: string; taskName?: string }>;
}) {
  const selections = readDevboxSelections(text, mentions);
  await requireDevboxTargetSource(identity, chat, task);
  const names = new Map<string, string>();
  const targets: DevboxTarget[] = [];
  for (const selection of selections) {
    if (!names.has(selection.devboxId)) {
      const devbox = await requireDevboxUse(selection.devboxId, identity).catch((error: unknown) => {
        if (error instanceof DevboxAccessError) throw new DevboxTargetError(error.message, error.status);
        throw error;
      });
      names.set(selection.devboxId, chatCreationDevboxName(devbox));
    }
    // Only server-saved queue snapshots can supply names. Always recheck live access and Task state.
    const snapshot = queuedSnapshots?.find(item => item.kind === 'devbox' && item.token === selection.token);
    const devboxName = snapshot?.devboxName ?? names.get(selection.devboxId)!;
    if (!selection.taskId) {
      targets.push({ ...selection, label: devboxName, devboxName });
      continue;
    }
    const targetTask = await getTaskForViewer(identity.ssoId, selection.taskId);
    if (!targetTask || targetTask.agent_id !== selection.devboxId || !canCreateTaskChat(targetTask)) {
      throw new DevboxTargetError('目标 Task 不属于所选 DevBox 或已不可用，请重新选择', 409);
    }
    const taskName = snapshot?.taskName ?? targetTask.name;
    targets.push({ ...selection, label: `${devboxName} / ${taskName}`, devboxName, taskName });
  }

  // Validate the same bounded prompt at enqueue time, before accepting a draft we could not deliver.
  const inputs = targets.map(target => ({
    ...target, createRequestId: createRequestId(chat.chat_id, messageId, targets.length > 1 ? target.token : undefined),
  }));
  try {
    return { targets, ...buildDevboxTargetsPrompt(text, inputs, messageId) };
  } catch (error) {
    throw new DevboxTargetError(error instanceof Error ? error.message : '无效的 DevBox 目标引用', 400);
  }
}

function paginate<T extends { key: string }>(entries: T[], after: string) {
  const sorted = entries.filter(entry => entry.key > after).sort((a, b) => a.key < b.key ? -1 : Number(a.key > b.key));
  const page = sorted.slice(0, PAGE_SIZE);
  return { page, nextCursor: sorted.length > PAGE_SIZE ? page[PAGE_SIZE - 1].key : null };
}

export async function searchDevboxTargets(identity: SessionIdentity, chatId: string, q: string, devboxId?: string, after = '') {
  if ((devboxId !== undefined && !validTargetId(devboxId)) || (after && !CURSOR.test(after))) {
    throw new DevboxTargetError('无效的 DevBox 查询参数', 400);
  }
  const chat = await getChatForOperator(identity.ssoId, chatId, { allowSharedContinue: false });
  const sourceTask = chat && await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!chat || !sourceTask) throw new DevboxTargetError('当前对话无法使用 DevBox 引用', 403);
  await requireDevboxTargetSource(identity, chat, sourceTask);
  const devboxes = (await listChatCreationDevboxes(identity, devboxId)).filter(devbox => validTargetId(devbox.devboxId));
  const query = q.trim().toLocaleLowerCase();
  const matches = (name: string, id: string) => !query || name.toLocaleLowerCase().includes(query) || id.toLowerCase().includes(query);
  const tasks = devboxId || query
    ? (await listChatCreationTasks(identity, devboxes.map(devbox => devbox.devboxId)))
        .filter(task => validTargetId(task.taskId) && matches(task.name, task.taskId))
    : [];
  if (devboxId) {
    const { page, nextCursor } = paginate(tasks.map(task => ({ key: task.taskId, taskId: task.taskId, name: task.name })), after);
    return { items: page.map(({ taskId, name }) => ({ taskId, name })), nextCursor };
  }
  const devboxesById = new Map(devboxes.map(devbox => [devbox.devboxId, devbox]));
  const { page, nextCursor } = paginate([
    ...devboxes.filter(devbox => matches(devbox.name, devbox.devboxId)).map(devbox => ({ key: devbox.devboxId, devboxId: devbox.devboxId, task: null })),
    ...tasks.map(task => ({ key: `${task.devboxId}:${task.taskId}`, devboxId: task.devboxId, task: { taskId: task.taskId, name: task.name } })),
  ], after);
  const results = new Map<string, (typeof devboxes)[number] & { tasks?: Array<{ taskId: string; name: string }> }>();
  for (const { devboxId: id, task } of page) {
    const devbox = devboxesById.get(id);
    if (!devbox) continue;
    const item = results.get(id) ?? { ...devbox };
    if (task) (item.tasks ??= []).push(task);
    results.set(id, item);
  }
  return { items: [...results.values()], nextCursor };
}
