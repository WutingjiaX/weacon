import 'server-only';
import { queryWeaconRows } from '../rds';
import { localChatsSchemaAvailable } from '../rds/schema';
import type { TaskChatRow } from '../tasks/registry';
import { buildLocalChatDiscovery } from './discovery-policy.mjs';

/** A user's registered terminal chats can be referenced from any of their executable chats. */
export async function listLocalMentionableChats(ownerSsoId: string): Promise<TaskChatRow[]> {
  if (!await localChatsSchemaAvailable()) return [];
  const discovery = buildLocalChatDiscovery([ownerSsoId], true);
  return queryWeaconRows<TaskChatRow>(
    `SELECT chat.*, task.task_id AS session_task_id, task.agent_id AS session_agent_id,
            task.name AS session_task_name, task.repos AS session_repos,
            owner_user.name AS owner_name, owner_user.email AS owner_email, owner_user.avatar AS owner_avatar
       FROM weacon_task_chats chat JOIN weacon_tasks task ON task.task_id = chat.task_id
       JOIN weacon_agents agent ON agent.agent_id = task.agent_id
       LEFT JOIN weacon_users owner_user ON owner_user.sso_id = chat.owner_sso_id
      WHERE chat.chat_kind = 'local-chat' AND task.workspace_kind = 'local' AND ${discovery.sql}
      ORDER BY COALESCE(chat.last_user_message_at, chat.created_at) DESC, chat.id DESC`, discovery.params,
  );
}
