import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import type { SessionIdentity } from '../auth';
import { getSelectedTeamId } from '../auth/user-settings';
import { getUserBySsoId } from '../auth/users';
import { requireTeamAgentAccess } from '../agent-configs/access';
import { readConfig, readConfigReference, type ConfigOwner } from '../agent-configs/store';
import { ensureUnifiedAgentStorage } from '../agent-configs/storage';
import { UserAgentConfigError } from '../agent-configs/files';
import type { AgentConfig } from '../agent-configs/types';
import { dispatchAction } from '../agents/registry';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { agentChatSchemaAvailable } from '../rds/schema';
import { agentAssetFiles } from '../../app/lib/agentAssets';
import { CHAT_PROVIDERS, providerLabel, isChatProvider, DEFAULT_AGENT_PROVIDER, type ChatProvider } from './providers';
import { createChat, type TaskChatRow } from './registry';

type Scope = 'personal' | 'team';
export interface AgentChatTarget { scope: Scope; agentId: number; teamId?: number }
export interface AgentChatRef {
  chat_id: string; task_id: string; agent_config_id: number; agent_legacy_id: number; agent_scope: Scope;
  agent_team_id: number | null; agent_name: string; agent_revision_at_create: number;
  source: 'direct' | 'mention' | 'fork' | 'local' | 'bot'; main_chat_id: string | null; source_message_id: string | null;
  initiator_sso_id: string; request_key: string; input_hash: string; chat_deleted_at: string | null;
}

export function hashAgentChatInput(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export async function requireAgentChatSchema(): Promise<void> {
  if (!await agentChatSchemaAvailable()) throw new UserAgentConfigError('Agent 对话需要 Weacon schema migration 075', 503);
}

export async function listAgentChatTargets(actor: SessionIdentity) {
  await requireAgentChatSchema();
  await ensureUnifiedAgentStorage();
  const teamId = await getSelectedTeamId(actor.ssoId);
  let canUseTeam = false;
  if (teamId != null) {
    try { canUseTeam = await requireTeamAgentAccess(actor, teamId, false) !== 'observer'; }
    catch (error) {
      if (!(error instanceof UserAgentConfigError) || !['TEAM_NOT_FOUND', 'TEAM_ARCHIVED'].includes(error.code)) throw error;
    }
  }
  const rows = await queryWeaconRows<{ agentId: number; scope: Scope; teamId: number | null; name: string; defaultProvider: string }>(
    `SELECT legacy.legacy_id AS agentId, config.type AS scope, config.team_id AS teamId,
            config.name, config.default_provider AS defaultProvider
       FROM weacon_agent_configs config
       JOIN weacon_agent_config_legacy_ids legacy ON legacy.agent_config_id = config.id
      WHERE (config.type = 'personal' AND (config.owner_sso_id = ? OR EXISTS (
        SELECT 1 FROM weacon_agent_config_imports imported WHERE imported.agent_config_id = config.id AND imported.importer_sso_id = ?
      ))) OR (config.type = 'team' AND config.team_id = ?)
      ORDER BY config.updated_at DESC, config.id DESC`,
    [actor.ssoId, actor.ssoId, canUseTeam ? teamId : null],
  );
  return { teamId, agents: rows.map((row) => ({
    ...row, agentId: Number(row.agentId), teamId: row.teamId == null ? undefined : Number(row.teamId),
    defaultProvider: isChatProvider(row.defaultProvider) ? row.defaultProvider : DEFAULT_AGENT_PROVIDER,
  })) };
}

async function authorizeAgentChatTarget(
  actor: SessionIdentity, value: unknown, selectedTeam: boolean, tx?: WeaconTransaction,
): Promise<{ owner: ConfigOwner; id: number }> {
  const ref = value as Partial<AgentChatTarget> | null;
  if (!ref || !Number.isSafeInteger(ref.agentId) || ref.agentId! <= 0
    || (ref.scope !== 'personal' && ref.scope !== 'team')
    || (ref.scope === 'personal' && ref.teamId !== undefined)) throw new UserAgentConfigError('Agent 引用无效，请重新选择');
  if (ref.scope === 'team') {
    const teamId = ref.teamId!;
    if (!Number.isSafeInteger(teamId) || teamId <= 0
      || (selectedTeam && await getSelectedTeamId(actor.ssoId) !== teamId)) {
      throw new UserAgentConfigError('请从当前团队重新选择 Agent', 403);
    }
    if (await requireTeamAgentAccess(actor, teamId, false, tx) === 'observer') {
      throw new UserAgentConfigError('团队观察者无法运行团队 Agent', 403);
    }
  }
  return { owner: { type: ref.scope, teamId: ref.teamId }, id: ref.agentId! };
}

export async function resolveAgentChatTarget(actor: SessionIdentity, value: unknown, selectedTeam: boolean, tx?: WeaconTransaction): Promise<AgentConfig> {
  const { owner, id } = await authorizeAgentChatTarget(actor, value, selectedTeam, tx);
  return readConfig(actor, owner, id, tx);
}

export async function resolveAgentChatTargetMetadata(actor: SessionIdentity, value: unknown, selectedTeam: boolean, tx?: WeaconTransaction,
  includeDispatchSettings = false) {
  const { owner, id } = await authorizeAgentChatTarget(actor, value, selectedTeam, tx);
  return readConfigReference(actor, owner, id, tx, includeDispatchSettings);
}

async function agentChatIdentity(ssoId: string, tx?: WeaconTransaction): Promise<SessionIdentity> {
  const user = tx
    ? await tx.queryOne<{ sso_id: string; email: string | null; username: string | null }>(
        'SELECT sso_id, email, username FROM weacon_users WHERE sso_id = ?', [ssoId])
    : await getUserBySsoId(ssoId);
  if (!user) throw new UserAgentConfigError('无法核验 Agent 对话的操作者', 403);
  return { ssoId: user.sso_id, email: user.email ?? '', username: user.username ?? '' };
}

/** The Bot owner supplies the configuration. Cross-team collaboration delegates use of this binding. */
export async function authorizeBotAgentChat(input: {
  target: AgentChatTarget; ownerSsoId: string; actorSsoId: string | null; allowCrossTeam: boolean;
}, tx?: WeaconTransaction): Promise<SessionIdentity> {
  const owner = await agentChatIdentity(input.ownerSsoId, tx);
  if (input.target.scope === 'team') {
    if (!input.actorSsoId) throw new UserAgentConfigError('团队 Agent 群聊需要由已注册的 Weacon 用户发起', 403);
    if (input.actorSsoId !== input.ownerSsoId) {
      const actor = await agentChatIdentity(input.actorSsoId, tx);
      if (!input.allowCrossTeam) await authorizeAgentChatTarget(actor, input.target, false, tx);
    }
  }
  return owner;
}

export async function requireAgentChatDevice(agentId: string, providers: ChatProvider[], requireStableRuntime = false): Promise<void> {
  const response = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { persist: false, affectsCircuitBreaker: false });
  const capabilities = (response.body as { result?: {
    agentChat?: number; agentAssets?: number; agentChatPreservesTaskOverlay?: number;
    providers?: Partial<Record<ChatProvider, { available?: boolean }>>;
  } } | null)?.result;
  if (!response.ok || capabilities?.agentChat !== 1) throw new UserAgentConfigError('Agent 对话需要升级当前 DevBox 的 weacon-agent', 409);
  if (requireStableRuntime && (capabilities.agentAssets !== 1 || capabilities.agentChatPreservesTaskOverlay !== 1)) {
    throw new UserAgentConfigError('个人 Bot 的 Agent 对话需要升级开发机 weacon-agent 以隔离会话资产', 409);
  }
  for (const provider of CHAT_PROVIDERS) {
    if (providers.includes(provider) && capabilities.providers?.[provider]?.available !== true) {
      throw new UserAgentConfigError(`当前 DevBox 无法使用 ${providerLabel(provider)}`, 409);
    }
  }
}

export async function readAgentChatRef(chatId: string, tx?: WeaconTransaction): Promise<AgentChatRef | null> {
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  return query<AgentChatRef>('SELECT * FROM weacon_agent_chat_refs WHERE chat_id = ? AND chat_deleted_at IS NULL', [chatId]);
}

function refTarget(ref: AgentChatRef): AgentChatTarget {
  return { scope: ref.agent_scope, agentId: Number(ref.agent_legacy_id),
    ...(ref.agent_team_id == null ? {} : { teamId: Number(ref.agent_team_id) }) };
}

export async function resolveAgentChatBinding(chatId: string, actor: SessionIdentity, tx?: WeaconTransaction): Promise<AgentConfig> {
  await requireAgentChatSchema();
  const ref = await readAgentChatRef(chatId, tx);
  if (!ref) throw new UserAgentConfigError('Agent 对话绑定不可用', 409);
  const config = await resolveAgentChatTarget(actor, refTarget(ref), false, tx);
  if (config.globalId !== Number(ref.agent_config_id)) throw new UserAgentConfigError('Agent 对话绑定已失效', 409);
  return config;
}

type RefInput = {
  chatId: string; taskId: string; actorSsoId: string; source: AgentChatRef['source'];
  config: Pick<AgentConfig, 'globalId' | 'id' | 'scope' | 'teamId' | 'name' | 'revision'>;
  requestKey: string; inputHash: string; mainChatId?: string; sourceMessageId?: string;
};
export async function insertAgentChatRef(tx: WeaconTransaction, input: RefInput): Promise<void> {
  await tx.execute(
    `INSERT INTO weacon_agent_chat_refs
      (chat_id, task_id, agent_config_id, agent_legacy_id, agent_scope, agent_team_id, agent_name, agent_revision_at_create,
       source, main_chat_id, source_message_id, initiator_sso_id, request_key, input_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [input.chatId, input.taskId, input.config.globalId, input.config.id, input.config.scope, input.config.teamId ?? null,
      input.config.name, input.config.revision ?? 1, input.source, input.mainChatId ?? null, input.sourceMessageId ?? null,
      input.actorSsoId, input.requestKey, input.inputHash],
  );
}

export async function insertAgentChat(tx: WeaconTransaction, input: RefInput & {
  ownerSsoId: string; provider: ChatProvider; title?: string; settings?: Parameters<typeof createChat>[0]['settings'];
}): Promise<void> {
  await createChat({ chatId: input.chatId, taskId: input.taskId, provider: input.provider, ownerSsoId: input.ownerSsoId,
    chatKind: 'agent-chat', title: input.title, parentChatId: input.mainChatId, settings: input.settings }, tx);
  await insertAgentChatRef(tx, input);
}

export async function insertDirectAgentChat(tx: WeaconTransaction, input: {
  chatId: string; taskId: string; actorSsoId: string; title?: string;
  config: RefInput['config'] & Pick<AgentConfig, 'defaultProvider'>;
  requestKey: string; inputHash: string;
  settings?: Parameters<typeof createChat>[0]['settings'];
}): Promise<void> {
  await insertAgentChat(tx, { ...input, source: 'direct', provider: input.config.defaultProvider,
    ownerSsoId: input.actorSsoId, title: input.title || input.config.name });
}

export async function createDirectAgentChat(input: { actor: SessionIdentity; taskId: string; devboxId: string; target: unknown; requestId: unknown; title?: string }) {
  await requireAgentChatSchema();
  if (typeof input.requestId !== 'string' || !/^[\w-]{1,64}$/.test(input.requestId)) {
    throw new UserAgentConfigError('创建 Agent 对话需要有效的 requestId');
  }
  const requestKey = hashAgentChatInput(['direct', input.actor.ssoId, input.taskId, input.requestId]);
  const ref = input.target as Partial<AgentChatTarget> | null;
  const inputHash = hashAgentChatInput([ref?.scope, ref?.teamId, ref?.agentId, input.title ?? null]);
  function recovery(row: AgentChatRef & { provider: ChatProvider }) {
    if (row.input_hash !== inputHash || row.chat_deleted_at) throw new UserAgentConfigError('该创建请求已用于其他对话或对话已删除', 409);
    return { chatId: row.chat_id, provider: row.provider };
  }
  const select = 'SELECT ref.*, chat.provider FROM weacon_agent_chat_refs ref LEFT JOIN weacon_task_chats chat ON chat.chat_id = ref.chat_id WHERE ref.request_key = ?';
  const existing = await queryOneWeaconRow<AgentChatRef & { provider: ChatProvider }>(select, [requestKey]);
  if (existing) return recovery(existing);
  const candidate = await resolveAgentChatTarget(input.actor, input.target, true);
  await requireAgentChatDevice(input.devboxId, [candidate.defaultProvider]);
  return withWeaconTransaction(async (tx) => {
    const task = await tx.queryOne<{ archived_at: string | null; worktree_status: string; agent_id: string; workspace_kind: string; status: string }>(
      'SELECT archived_at, worktree_status, agent_id, workspace_kind, status FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [input.taskId]);
    if (!task || task.archived_at || task.worktree_status !== 'ready' || task.workspace_kind !== 'task'
      || task.agent_id !== input.devboxId || ['deleting', 'delete_failed'].includes(task.status)) throw new UserAgentConfigError('任务未就绪或已归档', 409);
    const duplicate = await tx.queryOne<AgentChatRef & { provider: ChatProvider }>(select, [requestKey]);
    if (duplicate) return recovery(duplicate);
    const config = await resolveAgentChatTarget(input.actor, input.target, false, tx);
    if (config.defaultProvider !== candidate.defaultProvider) throw new UserAgentConfigError('Agent 默认 AI Agent 已变更，请重试', 409);
    const chatId = randomUUID();
    await insertDirectAgentChat(tx, { chatId, taskId: input.taskId, actorSsoId: input.actor.ssoId,
      title: input.title, config, requestKey, inputHash });
    return { chatId, provider: config.defaultProvider };
  });
}

export async function listAgentChatChildren(mainChatId: string) {
  if (!await agentChatSchemaAvailable()) return [];
  return queryWeaconRows<{
    chatId: string; messageId: string; name: string; provider: ChatProvider; status: string; answer: string | null;
    prompt: string; injected: number | boolean; createdAt: string; stopped: number | boolean;
    sourceResourceIds: string | string[] | null;
    actorId: string; actorName: string | null; actorAvatar: string | null;
  }>(`SELECT ref.chat_id AS chatId, ref.source_message_id AS messageId, ref.agent_name AS name,
          chat.provider, CASE WHEN run.status IN ('done','failed') THEN run.status WHEN queue.status = 'failed' THEN 'failed'
            WHEN queue.status IN ('running','dispatch_unknown') THEN 'running' ELSE 'queued' END AS status,
          COALESCE(run.answer, queue.last_error) AS answer, run.prompt, run.injected, ref.created_at AS createdAt,
          queue.status = 'cancelled' AS stopped,
          JSON_EXTRACT(queue.payload_json, '$.agentMentionChild.sourceResourceIds') AS sourceResourceIds,
          ref.initiator_sso_id AS actorId, COALESCE(actor.name, actor.username) AS actorName, actor.avatar AS actorAvatar
        FROM weacon_agent_chat_refs ref
        JOIN weacon_task_chats chat ON chat.chat_id = ref.chat_id
        JOIN weacon_subagent_runs run ON run.subagent_chat_id = ref.chat_id
        LEFT JOIN weacon_chat_message_queue queue ON queue.message_id = ref.chat_id AND queue.chat_id = ref.chat_id
        LEFT JOIN weacon_users actor ON actor.sso_id = ref.initiator_sso_id
       WHERE ref.main_chat_id = ? AND ref.chat_deleted_at IS NULL ORDER BY ref.created_at, ref.chat_id`, [mainChatId]);
}

export async function isAgentMentionFirstTurnPending(chatId: string): Promise<boolean> {
  await requireAgentChatSchema();
  return Boolean(await queryOneWeaconRow(
    `SELECT 1 FROM weacon_agent_chat_refs ref JOIN weacon_chat_message_queue queue ON queue.message_id = ref.chat_id
       WHERE ref.chat_id = ? AND ref.source = 'mention'
         AND queue.status IN ('queued','dispatching','dispatch_unknown','running') LIMIT 1`, [chatId],
  ));
}

export function prepareScopedAgentFiles(config: AgentConfig, chat: Pick<TaskChatRow, 'task_id' | 'chat_id'>) {
  const revision = hashAgentChatInput([config.globalId, config.unifiedVersion]);
  const path = `~/.weacon/tasks/${chat.task_id}/agent-runtime/chats/${chat.chat_id}/${revision}/files`;
  return { revision, path, runtime: { agentConfigId: config.globalId, revision, chatScoped: true, agentsMd: config.agentsMd, files: agentAssetFiles(config) } };
}

export async function prepareBoundAgentTurn(chat: TaskChatRow, actorSsoId: string, text: string) {
  const config = await resolveAgentChatBinding(chat.chat_id, await agentChatIdentity(actorSsoId));
  const { path, runtime } = prepareScopedAgentFiles(config, chat);
  const systemPrompt = `本轮请先读取绑定 Agent 的入口 ${path}/AGENTS.md，再执行任务。相对文件和 Skills 位于同一 files 目录。`;
  return {
    text: `<weacon-agent-instructions>\n${systemPrompt}\n</weacon-agent-instructions>\n\n${text}`,
    runtime,
  };
}

/** Keep the parent's native session ID stable on retries and distinct from its child's ID. */
export function agentChatFirstSessionId(injectionId: string): string {
  const hex = hashAgentChatInput(['agent-result-session', injectionId]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function agentMentionHasDeliveredResult(mainChatId: string, messageId: string): Promise<boolean> {
  return Boolean(await queryOneWeaconRow(
    `SELECT 1 FROM weacon_agent_chat_refs ref JOIN weacon_subagent_runs run ON run.subagent_chat_id = ref.chat_id
       WHERE ref.main_chat_id = ? AND ref.source_message_id = ? AND run.status = 'done' AND run.injected = 1 LIMIT 1`,
    [mainChatId, messageId],
  ));
}
