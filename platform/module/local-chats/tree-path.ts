import 'server-only';
import { queryOneWeaconRow } from '../rds';
import { localChatsSchemaAvailable, localFolderArchiveBridgeAvailable } from '../rds/schema';
import type { LocalChatTreePath } from './types';

/** A Chat link grants history access, not discovery of another owner's tree. */
export async function getLocalChatTreePath(ownerSsoId: string, chatId: string): Promise<LocalChatTreePath | null> {
  if (!await localChatsSchemaAvailable()) return null;
  const archiveBridge = await localFolderArchiveBridgeAvailable();
  const path = await queryOneWeaconRow<LocalChatTreePath>(
    `SELECT f.agent_id AS agentId, f.folder_id AS folderId, t.task_id AS taskId, c.chat_id AS chatId${archiveBridge ? ", (f.archived_at IS NOT NULL) AS archived" : ""}
       FROM weacon_local_chat_bindings cb
       JOIN weacon_task_chats c ON c.chat_id = cb.chat_id AND c.task_id = cb.task_id AND c.owner_sso_id = cb.owner_sso_id
       JOIN weacon_tasks t ON t.task_id = c.task_id AND t.owner_sso_id = c.owner_sso_id AND t.agent_id = cb.agent_id
       JOIN weacon_local_task_bindings b ON b.task_id = t.task_id AND b.folder_id = cb.folder_id
       JOIN weacon_local_folders f ON f.folder_id = b.folder_id AND f.owner_sso_id = t.owner_sso_id AND f.agent_id = t.agent_id
       JOIN weacon_agents a ON a.agent_id = f.agent_id AND a.owner_sso_id = f.owner_sso_id
      WHERE cb.owner_sso_id = ? AND cb.chat_id = ? AND cb.hidden_at IS NULL AND b.hidden_at IS NULL
        AND c.chat_kind = 'local-chat' AND t.workspace_kind = 'local' LIMIT 1`,
    [ownerSsoId, chatId],
  );
  return path && archiveBridge ? { ...path, archived: Boolean(path.archived) } : path;
}
