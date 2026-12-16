import 'server-only';
import { queryWeaconRows, queryOneWeaconRow } from '../rds';
import type { TaskChatRow } from '../tasks/registry';

const mountedBinding = `FROM weacon_local_chat_bindings b
  JOIN weacon_task_chats c ON c.chat_id = b.chat_id AND c.task_id = b.task_id AND c.owner_sso_id = b.owner_sso_id
    AND c.chat_kind = 'local-chat' AND c.provider = b.provider AND c.session_id = b.native_session_id
  JOIN weacon_tasks task ON task.task_id = b.task_id AND task.agent_id = b.agent_id AND task.owner_sso_id = b.owner_sso_id
  JOIN weacon_agents agent ON agent.agent_id = b.agent_id AND agent.owner_sso_id = b.owner_sso_id
  JOIN weacon_devbox_keys active_key ON active_key.id = (
    SELECT k.id FROM weacon_devbox_keys k WHERE k.agent_id = b.agent_id AND k.consumed_at IS NOT NULL
    ORDER BY k.consumed_at DESC, k.id DESC LIMIT 1
  )
  WHERE b.owner_sso_id = ? AND b.desktop_mounted = 1 AND b.hidden_at IS NULL AND active_key.owner_sso_id = b.owner_sso_id
    AND b.locator_id <> '' AND b.provider_home_key <> ''
    AND CAST(SHA2(JSON_ARRAY(active_key.key_value), 256) AS BINARY) = CAST(b.binding_generation AS BINARY)`;

export async function canReadMountedNativeChat(
  chat: Pick<TaskChatRow, 'chat_id' | 'task_id' | 'owner_sso_id' | 'provider' | 'session_id'>, ssoId: string,
): Promise<boolean> {
  if (chat.owner_sso_id !== ssoId) return false;
  return Boolean(await queryOneWeaconRow<{ chat_id: string }>(
    `SELECT b.chat_id ${mountedBinding} AND b.chat_id = ? AND b.task_id = ? AND b.provider = ? AND b.native_session_id = ?`,
    [ssoId, chat.chat_id, chat.task_id, chat.provider, chat.session_id],
  ));
}

export async function visibleMountedNativeChats(ssoId: string, chatIds: string[]) {
  if (!chatIds.length) return new Set<string>();
  const rows = await queryWeaconRows<{ chat_id: string }>(
    `SELECT b.chat_id ${mountedBinding} AND b.chat_id IN (${chatIds.map(() => '?').join(',')})`, [ssoId, ...chatIds],
  );
  return new Set(rows.map(row => row.chat_id));
}
