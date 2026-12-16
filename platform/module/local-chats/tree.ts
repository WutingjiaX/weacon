import 'server-only';
import { queryWeaconRows } from '../rds';
import { localChatsSchemaAvailable, localFolderArchiveBridgeAvailable, localFolderArchiveSchemaAvailable } from '../rds/schema';
import type { TaskChatRow, TaskRow } from '../tasks/registry';
import { decorateLocalChats } from './index';
import { LocalChatError } from './protocol';
import type { BranchKind, LocalFolderNode, LocalTreePage } from './types';

interface FolderRow {
  id: string | number;
  folder_id: string;
  agent_id: string;
  agent_name: string;
  display_name: string;
  cwd_absolute: string;
  archived_at?: string | null;
}

export async function listLocalTree(ownerSsoId: string, input: { archived?: boolean; agentId?: string; after?: string; limit?: number } = {}): Promise<LocalTreePage> {
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || input.after && !/^\d{1,20}$/.test(input.after)) {
    throw new LocalChatError('invalid tree pagination');
  }
  // Optional migration must not make old managed task lists unavailable.
  if (!await localChatsSchemaAvailable()) return { folders: [], nextCursor: null };
  const archiveBridge = await localFolderArchiveBridgeAvailable();
  if (input.archived && !archiveBridge) return { folders: [], nextCursor: null };
  const archiveSupported = await localFolderArchiveSchemaAvailable();
  const rows = await queryWeaconRows<FolderRow>(
    `SELECT f.*, COALESCE(NULLIF(a.name, ''), a.hostname, a.agent_id) AS agent_name
       FROM weacon_local_folders f JOIN weacon_agents a ON a.agent_id = f.agent_id AND a.owner_sso_id = f.owner_sso_id
      WHERE f.owner_sso_id = ? ${archiveBridge ? `AND f.archived_at IS ${input.archived ? 'NOT ' : ''}NULL` : ''} AND f.id > ? ${input.agentId ? 'AND f.agent_id = ?' : ''}
      ORDER BY f.id LIMIT ${limit + 1}`,
    [ownerSsoId, input.after ?? '0', ...(input.agentId ? [input.agentId] : [])],
  );
  const page = rows.slice(0, limit);
  if (!page.length) return { folders: [], nextCursor: null };
  const folderIds = page.map((row) => row.folder_id);
  const tasks = await queryWeaconRows<TaskRow & { folder_id: string; branch_kind: BranchKind; local_branch_name: string }>(
    `SELECT t.*, b.folder_id, b.branch_kind, b.branch_name AS local_branch_name
       FROM weacon_local_task_bindings b JOIN weacon_tasks t ON t.task_id = b.task_id
      WHERE b.folder_id IN (${folderIds.map(() => '?').join(',')}) AND b.hidden_at IS NULL
        AND t.owner_sso_id = ? AND t.workspace_kind = 'local'
      ORDER BY t.created_at DESC, t.id DESC`, [...folderIds, ownerSsoId],
  );
  const taskIds = tasks.map((task) => task.task_id);
  const chats = taskIds.length ? await decorateLocalChats(await queryWeaconRows<TaskChatRow>(
    `SELECT c.* FROM weacon_task_chats c
      WHERE c.task_id IN (${taskIds.map(() => '?').join(',')}) AND c.owner_sso_id = ? AND c.chat_kind = 'local-chat'
      ORDER BY (c.pinned_at IS NOT NULL) DESC, c.pinned_at DESC, COALESCE(c.last_user_message_at, c.created_at) DESC, c.id DESC`,
    [...taskIds, ownerSsoId],
  )) : [];
  const folders: LocalFolderNode[] = page.map((row) => ({ folderId: row.folder_id, agentId: row.agent_id,
    agentName: row.agent_name, name: row.display_name, cwdAbsolute: row.cwd_absolute, archivedAt: row.archived_at ?? null, archiveSupported,
    tasks: tasks.filter((task) => task.folder_id === row.folder_id).map((task) => ({ task,
      branchKind: task.branch_kind, branchName: task.local_branch_name, chats: chats.filter((chat) => chat.task_id === task.task_id) })),
  }));
  return { folders: folders.filter((folder) => folder.tasks.length > 0), nextCursor: rows.length > limit ? String(page.at(-1)!.id) : null };
}
