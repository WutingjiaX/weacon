import 'server-only';
import type { SessionIdentity } from '../auth';
import { canUseDevbox } from '../agents/access';
import { UserAgentConfigError } from '../agent-configs/files';
import { queryWeaconRows, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { chatCreationLinksSchemaAvailable, webAgentWorkspaceSchemaAvailable } from '../rds/schema';
import { agentMentionDisplayText, agentMentionToken } from '../../app/lib/chatMentions.mjs';
import { hashAgentChatInput, resolveAgentChatBinding, resolveAgentChatTargetMetadata } from './agent-chats';
import { chatSettings } from './app-server';
import { newWorkspaceConfig, requireWebDispatchSource, reserveAgentTaskDispatch, validateWebDispatchContent,
  wakeAgentTaskDispatch, type WebAgentDispatchSource } from './agent-task-dispatch';
import { orchestratorQueueReady } from './orchestrator-queue-compat.mjs';
import type { QueuedChatPayload } from './chat-message-queue';
import type { TaskChatRow, TaskRow } from './registry';
import { resolveReadyResources } from './resources';

type Input = {
  actor: SessionIdentity; chat: TaskChatRow; task: TaskRow; mentions: QueuedChatPayload['mentions'];
  selectedTeam: boolean; fullAccess?: boolean; resourceIds: string[]; sharedContinue?: boolean;
};

function workspacePermissions(chat: TaskChatRow, requestedFullAccess?: boolean) {
  const settings = chatSettings(chat.settings_json);
  const plan = settings.collaborationMode === 'plan' || settings.claudePermissionMode === 'plan';
  const claudeRestricted = chat.provider === 'claude-code' && settings.claudePermissionMode && settings.claudePermissionMode !== 'fullAccess';
  const fullAccess = Boolean(!plan && !claudeRestricted && requestedFullAccess !== false
    && (requestedFullAccess === true || settings.subagentFullAccess !== false));
  return { plan, fullAccess };
}

async function requireWebAgentWorkspace() {
  if (!await webAgentWorkspaceSchemaAvailable() || !await chatCreationLinksSchemaAvailable() || !orchestratorQueueReady()) {
    throw new UserAgentConfigError('网页 Agent 派发需要 Weacon schema 081 和已就绪的队列消费者', 503, 'SCHEMA_REQUIRED');
  }
}

export async function prepareWebAgentWorkspace(input: Input) {
  await requireWebAgentWorkspace();
  if (input.task.archived_at || ['deleting', 'delete_failed'].includes(input.task.status)
    || ['local-chat', 'temporary-chat'].includes(input.chat.chat_kind)) throw new UserAgentConfigError('当前对话无法派发 Agent', 409);
  if (input.chat.chat_kind === 'agent-chat') await resolveAgentChatBinding(input.chat.chat_id, input.actor);
  if (input.mentions.some((mention) => ['file', 'skill', 'user', 'devbox'].includes(mention.kind ?? ''))) {
    throw new UserAgentConfigError('跨工作区派发支持 Chat 引用和上传附件，请移除当前工作区的其他引用', 409);
  }
  const permissions = workspacePermissions(input.chat, input.fullAccess);
  const mentions = input.mentions.filter((item) => item.kind === 'chat');
  const resources = await resolveReadyResources(input.chat.owner_sso_id, input.chat.chat_id, input.resourceIds);
  const resourceIds = resources.map(({ resourceId }) => resourceId);
  const hasFiles = resources.some(({ kind }) => kind === 'file');
  const selections = [];
  const seen = new Set<string>();
  for (const mention of input.mentions) {
    if (mention.kind !== 'agent') continue;
    if (!mention.token || mention.token !== agentMentionToken(mention)) throw new UserAgentConfigError('Agent 引用无效，请重新选择');
    if (seen.has(mention.token)) continue;
    seen.add(mention.token);
    const target = { scope: mention.agentScope!, agentId: mention.agentConfigId!, teamId: mention.teamId };
    const config = await resolveAgentChatTargetMetadata(input.actor, target, input.selectedTeam, undefined, true);
    if (config.scope === 'personal' && config.readonly) throw new UserAgentConfigError('请使用你拥有的个人 Agent 或独立副本', 403);
    if (!config.boundWorkspace) newWorkspaceConfig(config);
    const source = { chatId: input.chat.chat_id, ownerSsoId: input.chat.owner_sso_id, name: config.name, provider: config.defaultProvider,
      sharedContinue: input.sharedContinue === true, resourceIds, mentions, hasFiles, ...permissions };
    validateWebDispatchContent(source, config.defaultProvider);
    selections.push({ target, config, source, mention: { ...mention, label: config.name } });
  }
  if (!selections.length) throw new UserAgentConfigError('请重新选择 Agent');
  return selections;
}

export async function dispatchWebAgentWorkspace(input: Input & { messageId: string; text: string; cwdRepo?: string; cwdPath?: string }) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.messageId)) throw new UserAgentConfigError('消息 ID 无效');
  await requireWebAgentWorkspace();
  const hash = hashAgentChatInput([input.actor.ssoId, input.text, input.resourceIds, input.mentions, input.fullAccess]);
  const readExisting = (tx?: WeaconTransaction) => (tx ? tx.query.bind(tx) : queryWeaconRows)<{ requestId: string; inputHash: string; actorId: string }>(
    `SELECT request_id AS requestId, input_hash AS inputHash, actor_sso_id AS actorId
      FROM weacon_agent_task_dispatches WHERE source_chat_id = ? AND source_message_id = ?`, [input.chat.chat_id, input.messageId]);
  const replay = (rows: Awaited<ReturnType<typeof readExisting>>) => {
    if (rows.some((row) => row.inputHash !== hash || row.actorId !== input.actor.ssoId)) throw new UserAgentConfigError('消息 ID 已用于其他派发', 409);
    return rows.map(({ requestId }) => ({ requestId }));
  };
  const existing = await readExisting();
  if (existing.length) return replay(existing);
  const legacy = await queryWeaconRows<{ chatId: string; inputHash: string; deletedAt: string | null }>(
    `SELECT ref.chat_id AS chatId, ref.input_hash AS inputHash, ref.chat_deleted_at AS deletedAt
       FROM weacon_agent_chat_refs ref WHERE ref.main_chat_id = ? AND ref.source_message_id = ?`, [input.chat.chat_id, input.messageId]);
  if (legacy.length) {
    const priorHash = hashAgentChatInput([input.actor.ssoId, input.text, input.resourceIds, input.mentions, input.cwdRepo, input.cwdPath, input.fullAccess]);
    if (legacy.some((row) => row.inputHash !== priorHash || row.deletedAt)) throw new UserAgentConfigError('消息 ID 已用于其他派发或目标对话已删除', 409);
    return legacy.map(({ chatId }) => ({ chatId }));
  }
  const selections = await prepareWebAgentWorkspace(input);
  const prompt = agentMentionDisplayText(input.text, selections.map(({ mention }) => mention));
  if (Buffer.byteLength(prompt) > 60_000) throw new UserAgentConfigError('Agent 派发消息过长，请缩短后重试');
  const createdAt = new Date().toISOString();
  const requests = await withWeaconTransaction(async (tx) => {
    const task = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [input.task.task_id]);
    if (!task || task.archived_at || ['deleting', 'delete_failed'].includes(task.status)) throw new UserAgentConfigError('来源 Task 已归档或删除', 409);
    const source = { ...selections[0].source, messageId: input.messageId, prompt, createdAt };
    const live = await requireWebDispatchSource(source, tx);
    const permissions = workspacePermissions(live, input.fullAccess);
    const prior = await readExisting(tx);
    if (prior.length) return { requests: replay(prior), wake: [] as string[] };
    if (source.resourceIds.length) {
      const slots = source.resourceIds.map(() => '?').join(',');
      const params = [source.chatId, source.ownerSsoId, ...source.resourceIds];
      const resources = await tx.query(`SELECT resource_id FROM weacon_chat_resources WHERE chat_id = ?
        AND owner_sso_id = ? AND status = 'ready' AND resource_id IN (${slots}) FOR UPDATE`, params);
      if (resources.length !== source.resourceIds.length) throw new UserAgentConfigError('原消息附件已失效', 409);
      await tx.execute(`UPDATE weacon_chat_resources SET used_at = CURRENT_TIMESTAMP(3) WHERE chat_id = ?
        AND owner_sso_id = ? AND status = 'ready' AND resource_id IN (${slots})`, params);
    }
    const jobs = [];
    for (const selection of selections) {
      const source: WebAgentDispatchSource = { ...selection.source, ...permissions, messageId: input.messageId, prompt, createdAt };
      validateWebDispatchContent(source, selection.config.defaultProvider);
      // The request key is bound to the origin message and target. Exact replays share the same job.
      const hex = hashAgentChatInput(['web-workspace-mention', source.chatId, source.messageId, selection.target]).slice(0, 32);
      const requestId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      const job = await reserveAgentTaskDispatch({ agentId: task.agent_id, requestId, target: selection.target, text: prompt },
        input.actor, selection.config, hash, tx, source);
      jobs.push(job);
    }
    await tx.execute(`UPDATE weacon_task_chats SET title = IF(title IS NULL OR title = '', ?, title),
      last_user_message_at = CURRENT_TIMESTAMP(3) WHERE chat_id = ?`, [Array.from(prompt.trim()).slice(0, 255).join(''), input.chat.chat_id]);
    return { requests: jobs.map(({ row }) => ({ requestId: row.request_id })), wake: jobs.flatMap(({ row, created }) => created ? [row.id] : []) };
  }, { isolationLevel: 'READ COMMITTED' });
  for (const id of requests.wake) wakeAgentTaskDispatch(id);
  return requests.requests;
}

export async function listWebAgentWorkspaceDispatches(sourceChatId: string, viewer: SessionIdentity) {
  if (!await webAgentWorkspaceSchemaAvailable()) return [];
  const rows = await queryWeaconRows<{
    requestId: string; chatId: string | null; taskId: string | null; messageId: string; devboxId: string | null;
    provider: WebAgentDispatchSource['provider'] | null; status: string; error: string | null;
    input: WebAgentDispatchSource | string; actorId: string; actorName: string | null; actorAvatar: string | null;
  }>(`SELECT d.request_id AS requestId, c.chat_id AS chatId, t.task_id AS taskId, d.source_message_id AS messageId,
      d.devbox_id AS devboxId, c.provider, d.web_input AS input,
      CASE WHEN d.status = 'failed' OR q.status = 'failed' OR t.status IN ('failed','setup_failed') THEN 'failed'
        WHEN q.status = 'cancelled' OR (d.chat_id IS NOT NULL AND c.chat_id IS NULL) THEN 'cancelled'
        WHEN q.status = 'succeeded' THEN 'done'
        WHEN q.status IN ('running','dispatch_unknown','dispatching') THEN 'running' ELSE 'queued' END AS status,
      COALESCE(q.last_error, d.error, t.setup_error) AS error, d.actor_sso_id AS actorId,
      COALESCE(actor.name, actor.username) AS actorName, actor.avatar AS actorAvatar
    FROM weacon_agent_task_dispatches d
    LEFT JOIN weacon_tasks t ON t.task_id = COALESCE(d.bound_task_id, d.task_id)
    LEFT JOIN weacon_task_chats c ON c.chat_id = d.chat_id AND c.task_id = t.task_id
    LEFT JOIN weacon_chat_message_queue q ON q.message_id = d.first_message_id AND q.chat_id = d.chat_id
    LEFT JOIN weacon_users actor ON actor.sso_id = d.actor_sso_id
    WHERE d.source_chat_id = ? ORDER BY d.source_message_id, d.request_id`, [sourceChatId]);
  const permissions = new Map<string, Promise<boolean>>();
  return Promise.all(rows.map(async (row) => {
    const input = typeof row.input === 'string' ? JSON.parse(row.input) as WebAgentDispatchSource : row.input;
    const canRead = row.actorId === viewer.ssoId || await (async () => {
      if (!row.devboxId) return false;
      const check = permissions.get(row.devboxId) ?? canUseDevbox(row.devboxId, viewer);
      permissions.set(row.devboxId, check);
      return check;
    })();
    return { requestId: row.requestId, chatId: canRead ? row.chatId : null, taskId: canRead ? row.taskId : null,
      messageId: row.messageId, name: input.name, provider: row.provider ?? input.provider, status: row.status,
      answer: canRead ? row.error : null, prompt: input.prompt, injected: false, standalone: true,
      createdAt: input.createdAt, stopped: row.status === 'cancelled', sourceResourceIds: input.resourceIds,
      actorId: row.actorId, actorName: row.actorName, actorAvatar: row.actorAvatar };
  }));
}
