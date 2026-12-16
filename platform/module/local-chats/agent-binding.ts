import 'server-only';
import { withBase } from '../../app/lib/basePath';
import type { SessionIdentity } from '../auth';
import { getUserBySsoId } from '../auth/users';
import { type WeaconTransaction, withWeaconTransaction } from '../rds';
import { localAgentActivationsSchemaAvailable, localChatsSchemaAvailable } from '../rds/schema';
import {
  hashAgentChatInput, insertAgentChatRef, requireAgentChatSchema, resolveAgentChatTargetMetadata,
  type AgentChatRef, type AgentChatTarget,
} from '../tasks/agent-chats';
import { LocalChatError } from './protocol';
import { localAgentSessionClaimKey, localChatSessionKey, lockActiveLocalAgent, type LocalAgentIdentity } from './store';
import type { LocalChatBinding } from './types';

interface LocalAgentBindingRequest {
  agentId: string;
  locatorId: string;
  chatId: string;
  agentRef: AgentChatTarget;
  configId: number;
  revision: number;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const LOCATOR_ID = /^[a-f0-9]{64}$/;

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function parseLocalAgentBindingRequest(value: unknown): LocalAgentBindingRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LocalChatError('无效的 Agent 绑定请求');
  const input = value as Record<string, unknown>;
  const { agentId, locatorId, chatId } = input;
  if (Object.keys(input).some((field) => !['agentId', 'locatorId', 'chatId', 'agentRef', 'configId', 'revision'].includes(field))
    || typeof agentId !== 'string' || !ID.test(agentId) || typeof chatId !== 'string' || !ID.test(chatId)
    || typeof locatorId !== 'string' || !LOCATOR_ID.test(locatorId)) {
    throw new LocalChatError('无效的 Agent 绑定请求');
  }
  return { agentId, locatorId, chatId, ...parseLocalAgentConfigReference(input) };
}

export function parseLocalAgentConfigReference(input: Record<string, unknown>): Pick<LocalAgentBindingRequest, 'agentRef' | 'configId' | 'revision'> {
  const { agentRef, configId, revision } = input;
  if (!isPositiveInteger(configId) || !isPositiveInteger(revision) || !agentRef || typeof agentRef !== 'object' || Array.isArray(agentRef)) {
    throw new LocalChatError('无效的 Agent 引用');
  }
  const target = agentRef as Record<string, unknown>;
  const { scope, agentId: targetId, teamId } = target;
  if (Object.keys(target).some((field) => !['scope', 'agentId', 'teamId'].includes(field))
    || !isPositiveInteger(targetId) || (scope !== 'personal' && scope !== 'team')
    || (scope === 'personal' ? teamId !== undefined : !isPositiveInteger(teamId))) {
    throw new LocalChatError('无效的 Agent 引用');
  }
  return { agentRef: { scope, agentId: targetId, ...(typeof teamId === 'number' ? { teamId } : {}) },
    configId, revision };
}

export async function bindLocalAgentConversation(input: LocalAgentBindingRequest, identity: LocalAgentIdentity) {
  if (input.agentId !== identity.agentId) throw new LocalChatError('开发机凭证无效', 401, 'LOCAL_CHAT_UNAUTHORIZED');
  await requireAgentChatSchema();
  if (!await localChatsSchemaAvailable()) throw new LocalChatError('本地对话需要升级平台数据库', 409, 'LOCAL_CHAT_SCHEMA_REQUIRED');
  const activationEnabled = await localAgentActivationsSchemaAvailable();
  const actor = await localAgentActor(identity);
  const taskId = await withWeaconTransaction(async (tx) => {
    await lockActiveLocalAgent(tx, identity);
    const binding = await readLocalAgentConversation(tx, identity, { chatId: input.chatId, locatorId: input.locatorId });
    if (!binding) throw new LocalChatError('当前终端对话尚未登记或已隐藏，请确认 Weacon 插件状态', 404, 'LOCAL_CHAT_NOT_REGISTERED');
    const config = await resolveAgentChatTargetMetadata(actor, input.agentRef, false, tx);
    if (config.globalId !== input.configId || input.revision > config.revision) {
      throw new LocalChatError('Agent 配置已变化，请重新获取', 409, 'LOCAL_AGENT_CONFIG_CHANGED');
    }
    // Old Agent versions can bind after a new version has reserved this session. Serialize on the
    // same device row and honor that selection before either path can write the conversation ref.
    const sessionKey = localChatSessionKey(identity, binding.provider, binding.provider_home_key, binding.native_session_id);
    const pending = activationEnabled ? await tx.queryOne<{
      activation_id: string; agent_config_id: number; agent_revision: number; locator_id: string;
    }>(`SELECT activation_id, agent_config_id, agent_revision, locator_id FROM weacon_local_agent_activations
      WHERE claim_key = ? AND state = 'pending_native' AND expires_at > CURRENT_TIMESTAMP(3) FOR UPDATE`,
    [localAgentSessionClaimKey(identity, sessionKey)]) : null;
    if (pending && (Number(pending.agent_config_id) !== config.globalId || pending.locator_id !== binding.locator_id)) {
      throw new LocalChatError('该原生会话已有其他 Agent 启动请求', 409, 'LOCAL_AGENT_BINDING_CONFLICT');
    }
    if (pending && Number(pending.agent_revision) !== input.revision) {
      throw new LocalChatError('该原生会话已登记其他 Agent 配置版本', 409, 'LOCAL_AGENT_CONFIG_CHANGED');
    }
    await ensureLocalAgentChatReference(tx, binding, actor, config, input.revision);
    if (pending) {
      await tx.execute(`UPDATE weacon_local_agent_activations SET state = 'attached', chat_id = ?
        WHERE activation_id = ?`, [binding.chat_id, pending.activation_id]);
    }
    return binding.task_id;
  });
  return { chatId: input.chatId, taskId, chatUrl: localAgentChatUrl(taskId, input.chatId) };
}

export async function localAgentActor(identity: LocalAgentIdentity): Promise<SessionIdentity> {
  const user = await getUserBySsoId(identity.ownerSsoId);
  if (!user) throw new LocalChatError('绑定用户不存在', 401, 'LOCAL_CHAT_UNAUTHORIZED');
  return { ssoId: identity.ownerSsoId, username: user.username ?? '', email: user.email ?? '' };
}

export function localAgentChatUrl(taskId: string, chatId: string): string {
  return withBase(`/tasks?${new URLSearchParams({ task: taskId, chat: chatId })}`);
}

type LocalConversation = Pick<LocalChatBinding, 'chat_id' | 'task_id' | 'folder_id' | 'provider' | 'provider_home_key' | 'native_session_id' | 'locator_id'>;

export function readLocalAgentConversation(
  tx: WeaconTransaction, identity: LocalAgentIdentity,
  target: { chatId: string; locatorId: string } | { sessionKey: string; locatorId: string },
): Promise<LocalConversation | null> {
  const byChat = 'chatId' in target;
  return tx.queryOne<LocalConversation>(
    `SELECT binding.chat_id, binding.task_id, binding.folder_id, binding.provider, binding.provider_home_key,
            binding.native_session_id, binding.locator_id
       FROM weacon_local_chat_bindings binding
       JOIN weacon_task_chats chat ON chat.chat_id = binding.chat_id AND chat.task_id = binding.task_id
         AND chat.owner_sso_id = binding.owner_sso_id AND chat.provider = binding.provider AND chat.session_id = binding.native_session_id
       JOIN weacon_tasks task ON task.task_id = binding.task_id AND task.agent_id = binding.agent_id AND task.owner_sso_id = binding.owner_sso_id
       JOIN weacon_local_task_bindings local_branch ON local_branch.task_id = binding.task_id AND local_branch.folder_id = binding.folder_id
      WHERE binding.${byChat ? 'chat_id' : 'session_key'} = ? AND binding.locator_id = ? AND binding.agent_id = ? AND binding.owner_sso_id = ?
        AND binding.binding_generation = ? AND binding.hidden_at IS NULL AND local_branch.hidden_at IS NULL
        AND chat.chat_kind = 'local-chat' AND task.workspace_kind = 'local'`,
    [byChat ? target.chatId : target.sessionKey, target.locatorId, identity.agentId, identity.ownerSsoId, identity.bindingGeneration],
  );
}

export async function ensureLocalAgentChatReference(
  tx: WeaconTransaction, binding: LocalConversation, actor: SessionIdentity,
  config: Awaited<ReturnType<typeof resolveAgentChatTargetMetadata>>, revision: number,
): Promise<void> {
  const previous = await tx.queryOne<Pick<AgentChatRef, 'source' | 'agent_config_id' | 'task_id' | 'chat_deleted_at'>>(
    'SELECT source, agent_config_id, task_id, chat_deleted_at FROM weacon_agent_chat_refs WHERE chat_id = ? FOR UPDATE', [binding.chat_id],
  );
  if (previous) {
    if (previous.source !== 'local' || previous.chat_deleted_at || previous.task_id !== binding.task_id
      || Number(previous.agent_config_id) !== config.globalId) {
      throw new LocalChatError('该终端对话已绑定其他 Agent，请在新会话中使用所选 Agent', 409, 'LOCAL_AGENT_BINDING_CONFLICT');
    }
    return;
  }
  await insertAgentChatRef(tx, {
    chatId: binding.chat_id, taskId: binding.task_id, actorSsoId: actor.ssoId,
    config: { ...config, revision }, source: 'local',
    requestKey: hashAgentChatInput(['local', binding.chat_id]),
    inputHash: hashAgentChatInput([config.globalId, revision]),
  });
}
