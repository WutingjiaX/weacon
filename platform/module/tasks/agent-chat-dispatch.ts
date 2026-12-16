import 'server-only';
import { randomUUID } from 'node:crypto';
import type { SessionIdentity } from '../auth';
import { UserAgentConfigError } from '../agent-configs/files';
import { queryWeaconRows } from '../rds';
import { ensureChatMessageQueueSchema } from '../rds/schema';
import { agentMentionDisplayText, agentMentionToken } from '../../app/lib/chatMentions.mjs';
import { chatSettings } from './app-server';
import { blockingSetupFailure } from './setup-readiness';
import { resolveReadyResources } from './resources';
import type { TaskChatRow, TaskRow } from './registry';
import { createSubagentRun } from './subagent-runs';
import { acceptAgentMentionWithResume } from './subagent-injection-control';
import { drainChatMessageQueue, enqueueChatMessageInTransaction, type QueuedChatPayload } from './chat-message-queue';
import { hashAgentChatInput, insertAgentChat, requireAgentChatDevice, requireAgentChatSchema,
  resolveAgentChatBinding, resolveAgentChatTarget, type AgentChatTarget } from './agent-chats';
import { recordTaskChatCreation } from './create-task-chat';
import { insertChatCreationLink, isChatTreeDeletionActive } from './chat-creation-links';

type Mention = QueuedChatPayload['mentions'][number];

function childPermissions(chat: TaskChatRow, requestedFullAccess?: boolean) {
  const settings = chatSettings(chat.settings_json);
  const plan = settings.collaborationMode === 'plan' || settings.claudePermissionMode === 'plan';
  const restrictedClaude = chat.provider === 'claude-code' && settings.claudePermissionMode
    && settings.claudePermissionMode !== 'fullAccess';
  const fullAccess = !plan && !restrictedClaude && requestedFullAccess !== false
    && (requestedFullAccess === true || settings.subagentFullAccess !== false);
  return { plan, fullAccess };
}

export async function prepareAgentMentionDispatch(input: {
  actor: SessionIdentity; chat: TaskChatRow; task: TaskRow; mentions: Mention[];
  selectedTeam: boolean; fullAccess?: boolean; resourceIds: string[];
}) {
  await requireAgentChatSchema();
  if (input.task.archived_at || input.task.worktree_status !== 'ready'
    || input.task.status === 'deleting' || input.task.status === 'delete_failed'
    || input.chat.chat_kind === 'local-chat' || input.chat.chat_kind === 'temporary-chat' || input.chat.parent_chat_id) {
    throw new UserAgentConfigError('当前对话无法派发 Agent 子对话', 409);
  }
  if (input.chat.chat_kind === 'agent-chat') await resolveAgentChatBinding(input.chat.chat_id, input.actor);
  const gate = blockingSetupFailure(input.task);
  if (gate) throw new UserAgentConfigError(gate.error, 409);
  if (input.mentions.some((mention) => mention.kind === 'user')) {
    throw new UserAgentConfigError('Agent 子对话需要独立授权的用户会话资料，请打开子对话后重新选择', 409);
  }
  const { fullAccess } = childPermissions(input.chat, input.fullAccess);
  const targets = new Map<string, { ref: AgentChatTarget; config: Awaited<ReturnType<typeof resolveAgentChatTarget>>; mention: Mention }>();
  for (const mention of input.mentions) {
    if (mention.kind !== 'agent') continue;
    if (!mention.token || mention.token !== agentMentionToken(mention)) throw new UserAgentConfigError('Agent 引用无效，请重新选择');
    if (targets.has(mention.token)) continue;
    const ref = { scope: mention.agentScope!, agentId: mention.agentConfigId!, teamId: mention.teamId };
    const config = await resolveAgentChatTarget(input.actor, ref, input.selectedTeam);
    if (config.defaultProvider === 'antigravity' && !fullAccess) {
      throw new UserAgentConfigError('Antigravity 需要全部权限，请为目标 Agent 选择支持当前权限的 AI Agent', 409);
    }
    targets.set(mention.token, { ref, config, mention: { ...mention, label: config.name } });
  }
  const selections = [...targets.values()];
  if (!selections.length) throw new UserAgentConfigError('请重新选择 Agent');
  const resources = await resolveReadyResources(input.chat.owner_sso_id, input.chat.chat_id, input.resourceIds);
  for (const { config } of selections) {
    if (resources.some((item) => item.kind === 'file') && !['codex', 'claude-code', 'traex', 'antigravity'].includes(config.defaultProvider)) {
      throw new UserAgentConfigError(`当前引用的 Agent「${config.name}」无法接收文件附件`, 409);
    }
    if (input.mentions.some((item) => item.kind === 'chat') && config.defaultProvider === 'antigravity') {
      throw new UserAgentConfigError('Antigravity 暂不支持 Chat 会话资料引用', 409);
    }
  }
  await requireAgentChatDevice(input.task.agent_id, [input.chat.provider, ...selections.map(({ config }) => config.defaultProvider)]);
  return selections;
}

export async function dispatchAgentMentionMessage(input: Parameters<typeof prepareAgentMentionDispatch>[0] & {
  messageId: string; text: string; cwdRepo?: string; cwdPath?: string; sharedContinue?: boolean;
  observedPauseId?: string | null;
}) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.messageId)) throw new UserAgentConfigError('消息 ID 无效');
  await requireAgentChatSchema();
  const contentHash = hashAgentChatInput([input.actor.ssoId, input.text, input.resourceIds, input.mentions,
    input.cwdRepo, input.cwdPath, input.fullAccess]);
  const main = input.chat;
  type PriorDispatch = { chatId: string; provider: TaskChatRow['provider']; inputHash: string; deletedAt: string | null };
  const priorSql = `SELECT ref.chat_id AS chatId, chat.provider, ref.input_hash AS inputHash, ref.chat_deleted_at AS deletedAt
         FROM weacon_agent_chat_refs ref LEFT JOIN weacon_task_chats chat ON chat.chat_id = ref.chat_id
        WHERE ref.main_chat_id = ? AND ref.source_message_id = ? ORDER BY ref.created_at, ref.chat_id`;
  const priorParams = [main.chat_id, input.messageId];
  function replay(prior: PriorDispatch[]) {
    if (prior.some((row) => row.inputHash !== contentHash || row.deletedAt || !row.provider)) {
      throw new UserAgentConfigError('消息 ID 已使用或子对话已删除', 409);
    }
    return prior.map(({ chatId, provider }) => ({ chatId, provider }));
  }
  const existing = await queryWeaconRows<PriorDispatch>(priorSql, priorParams);
  if (existing.length) return replay(existing);
  const selections = await prepareAgentMentionDispatch(input);
  await ensureChatMessageQueueSchema();
  const prompt = agentMentionDisplayText(input.text, selections.map(({ mention }) => mention));
  if (Buffer.byteLength(prompt, 'utf8') > 60_000) throw new UserAgentConfigError('Agent 派发消息过长，请缩短后重试');
  const { value: records, created: accepted } = await acceptAgentMentionWithResume(main.chat_id, input.observedPauseId, async (tx) => {
    const task = await tx.queryOne<Pick<TaskRow, 'archived_at' | 'worktree_status' | 'agent_id' | 'status'>>(
      'SELECT archived_at, worktree_status, agent_id, status FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [main.task_id]);
    if (!task || task.archived_at || task.status === 'deleting' || task.status === 'delete_failed'
      || task.worktree_status !== 'ready' || task.agent_id !== input.task.agent_id) throw new UserAgentConfigError('任务未就绪或已归档', 409);
    const liveMain = await tx.queryOne<TaskChatRow>('SELECT * FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [main.chat_id]);
    if (!liveMain || (input.sharedContinue && !liveMain.allow_shared_continue)) throw new UserAgentConfigError('主对话不可继续发送', 403);
    if (isChatTreeDeletionActive(liveMain.settings_json)) throw new UserAgentConfigError('主对话正在删除', 409);
    const sourceSettings = chatSettings(liveMain.settings_json);
    const { plan, fullAccess } = childPermissions(liveMain, input.fullAccess);
    const prior = await tx.query<PriorDispatch>(priorSql, priorParams);
    if (prior.length) return { value: replay(prior), created: false };
    if (input.resourceIds.length) {
      const ids = [...new Set(input.resourceIds)];
      const slots = ids.map(() => '?').join(', ');
      const count = await tx.execute(
        `UPDATE weacon_chat_resources SET used_at = CURRENT_TIMESTAMP(3)
          WHERE chat_id = ? AND owner_sso_id = ? AND status = 'ready' AND resource_id IN (${slots})`,
        [main.chat_id, main.owner_sso_id, ...ids]);
      if (count.affectedRows !== ids.length) throw new UserAgentConfigError('原消息附件已失效', 409);
    }
    const created: Array<{ chatId: string; provider: TaskChatRow['provider'] }> = [];
    for (const selected of selections) {
      const config = await resolveAgentChatTarget(input.actor, selected.ref, false, tx);
      if (config.defaultProvider !== selected.config.defaultProvider || config.globalId !== selected.config.globalId) {
        throw new UserAgentConfigError('Agent 默认 AI Agent 或权限已变更，请重新发送', 409);
      }
      if (config.defaultProvider === 'antigravity' && !fullAccess) throw new UserAgentConfigError('当前会话权限无法派发 Antigravity', 409);
      const chatId = randomUUID();
      const actionId = `agent-mention-${randomUUID()}`;
      const settings = { cwdRepo: main.chat_kind === 'feature-chat' ? undefined : sourceSettings.cwdRepo ?? input.cwdRepo,
        cwdPath: main.chat_kind === 'feature-chat' ? '.' : sourceSettings.cwdPath ?? input.cwdPath ?? '.',
        ...(plan ? { collaborationMode: 'plan' as const } : {}),
        ...(config.defaultProvider === 'claude-code' ? {
          claudePermissionMode: plan ? 'plan' as const : fullAccess ? 'fullAccess' as const : 'manual' as const,
        } : {}),
        subagentDispatchActionId: actionId, subagentFullAccess: fullAccess };
      await insertAgentChat(tx, {
        chatId, taskId: main.task_id, actorSsoId: input.actor.ssoId, config, source: 'mention',
        ownerSsoId: main.owner_sso_id, provider: config.defaultProvider, title: config.name, settings,
        requestKey: hashAgentChatInput(['mention', main.chat_id, input.messageId, config.globalId]),
        inputHash: contentHash, mainChatId: main.chat_id, sourceMessageId: input.messageId,
      });
      await createSubagentRun({ subagentChatId: chatId, subagentSessionId: null, mainChatId: main.chat_id,
        mainSessionId: liveMain.session_id, mainTaskId: main.task_id, ownerSsoId: main.owner_sso_id,
        label: config.name, prompt }, tx);
      await insertChatCreationLink(tx, { sourceChatId: main.chat_id, targetChatId: chatId,
        creationKind: 'agent_mention', sourceMessageId: input.messageId });
      await enqueueChatMessageInTransaction(tx, {
        chat: { ...main, chat_id: chatId, session_id: null, provider: config.defaultProvider,
          chat_kind: 'agent-chat', parent_chat_id: main.chat_id, settings_json: settings },
        ownerSsoId: main.owner_sso_id, messageId: chatId, actionId,
        payload: { text: prompt, mentions: input.mentions.filter((item) => item.kind !== 'agent'),
          resourceIds: [], submittedBySsoId: input.actor.ssoId, subagentAllowed: false,
          fullAccess, agentMentionChild: { parentChatId: main.chat_id, sourceResourceIds: input.resourceIds } },
      });
      created.push({ chatId, provider: config.defaultProvider });
    }
    await tx.execute(
      `UPDATE weacon_task_chats SET title = IF(title IS NULL OR title = '', ?, title),
        last_user_message_at = CURRENT_TIMESTAMP(3) WHERE chat_id = ?`,
      [Array.from(prompt.trim()).slice(0, 255).join(''), main.chat_id],
    );
    return { value: created, created: true };
  });
  if (accepted && input.observedPauseId) void (await import('./subagent-inject')).drainMainChat(main.chat_id);
  for (const { chatId, provider } of records) {
    await recordTaskChatCreation(input.actor.ssoId, chatId, main.task_id, provider);
    void drainChatMessageQueue(chatId);
  }
  return records;
}
