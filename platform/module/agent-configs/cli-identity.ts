import 'server-only';
import { getAgent } from '../agents/registry';
import { getUserBySsoId } from '../auth/users';
import { authenticateBoundAgent } from '../devbox/keys';
import { queryOneWeaconRow, type WeaconTransaction } from '../rds';
import { UserAgentConfigError } from './files';
import type { SessionIdentity } from '../auth';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export async function agentConfigCliIdentity(bearer: string, input: Record<string, unknown>): Promise<{ actor: SessionIdentity; chatId?: string }> {
  if (typeof input.agentId !== 'string' || !ID.test(input.agentId)) throw new UserAgentConfigError('agentId 无效');
  const agent = await getAgent(input.agentId);
  if (!agent) throw new UserAgentConfigError('开发机不存在', 401, 'INVALID_AGENT');
  const auth = await authenticateBoundAgent(bearer, input.agentId, agent.device_type);
  if (!auth.ok || !auth.ownerSsoId || auth.ownerSsoId !== agent.owner_sso_id) throw new UserAgentConfigError('开发机凭证无效', 401, 'INVALID_AGENT');
  const user = await getUserBySsoId(auth.ownerSsoId);
  if (!user) throw new UserAgentConfigError('绑定用户不存在', 401, 'INVALID_AGENT');
  const actor = { ssoId: auth.ownerSsoId, username: user.username ?? '', email: user.email ?? '' };
  const source = input.sourceContext as Record<string, unknown> | undefined;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new UserAgentConfigError('缺少可信操作上下文', 403, 'INVALID_CONTEXT');
  if (source.kind === 'local' && Object.keys(source).length === 1) return { actor };
  if (source.kind !== 'task' || Object.keys(source).some((key) => !['kind', 'taskId', 'chatId', 'provider'].includes(key))
    || typeof source.taskId !== 'string' || !ID.test(source.taskId) || typeof source.chatId !== 'string' || !ID.test(source.chatId)) {
    throw new UserAgentConfigError('Task 操作上下文无效', 403, 'INVALID_CONTEXT');
  }
  await requireAgentConfigChatActor(actor, input.agentId, { taskId: source.taskId, chatId: source.chatId, provider: source.provider });
  return { actor, chatId: source.chatId };
}

export async function requireAgentConfigChatActor(actor: SessionIdentity, agentId: string,
  source: { taskId: string; chatId: string; provider: unknown }, tx?: WeaconTransaction): Promise<void> {
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const chat = await query<{
    owner_sso_id: string; provider: string; allow_shared_continue?: number | boolean;
    bound_agent_id: string; task_owner: string; task_status: string; archived_at: string | null;
  }>(`SELECT chat.*, task.agent_id AS bound_agent_id, task.owner_sso_id AS task_owner, task.status AS task_status, task.archived_at
       FROM weacon_task_chats chat JOIN weacon_tasks task ON task.task_id = chat.task_id
      WHERE chat.chat_id = ? AND chat.task_id = ?`, [source.chatId, source.taskId]);
  if (!chat || chat.owner_sso_id !== actor.ssoId || chat.task_owner !== actor.ssoId || chat.bound_agent_id !== agentId
    || chat.provider !== source.provider || chat.archived_at || chat.task_status !== 'ready' || chat.allow_shared_continue) {
    throw new UserAgentConfigError('此对话不能证明当前操作者身份，请使用本人私有 Task 对话或本机终端', 403, 'ACTOR_CONTEXT_REQUIRED');
  }
  const bot = await query<{ chat_id: string }>('SELECT chat_id FROM weacon_bot_chat_origins WHERE chat_id = ?', [source.chatId]);
  const legacyBot = await query<{ chat_id: string }>(
    'SELECT current_chat_id AS chat_id FROM weacon_user_bot_conversations WHERE current_chat_id = ? LIMIT 1', [source.chatId],
  );
  const collaboration = await query<{ chat_id: string }>('SELECT chat_id FROM weacon_chat_collaborations WHERE chat_id = ?', [source.chatId]);
  const foreignActor = await query<{ id: number }>(
    'SELECT id FROM weacon_chat_message_attributions WHERE chat_id = ? AND actor_sso_id <> ? LIMIT 1', [source.chatId, actor.ssoId],
  );
  if (bot || legacyBot || collaboration || foreignActor) throw new UserAgentConfigError('Bot 或协作对话暂不支持此操作，请使用本人私有 Task 对话或本机终端', 403, 'ACTOR_CONTEXT_REQUIRED');
}
