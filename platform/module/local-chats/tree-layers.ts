import 'server-only';
import { queryWeaconRows } from '../rds';
import { localChatsSchemaAvailable, localFolderArchiveBridgeAvailable, localFolderArchiveSchemaAvailable } from '../rds/schema';
import type { TaskChatRow, TaskRow } from '../tasks/registry';
import { decorateLocalChats } from './index';
import { LocalChatError } from './protocol';
import type { BranchKind, LocalBranchSummary, LocalFolderSummary, LocalTreeLayerPage } from './types';

interface LayerInput {
  archived?: boolean;
  level: string;
  agentId?: string;
  folderId?: string;
  taskId?: string;
  after?: string;
  limit?: number;
}
interface FolderRow {
  id: string | number;
  folder_id: string;
  agent_id: string;
  agent_name: string;
  display_name: string;
  cwd_absolute: string;
  archived_at?: string | null;
}

/** Only read the requested layer. Ancestor joins fence every request to its current owner. */
export async function listLocalTreeLayer(ownerSsoId: string, input: LayerInput): Promise<
  LocalTreeLayerPage<LocalFolderSummary | LocalBranchSummary | TaskChatRow>
> {
  const limit = input.limit ?? 50;
  if (!['folders', 'branches', 'chats'].includes(input.level) || !input.agentId
    || input.level !== 'folders' && !input.folderId || input.level === 'chats' && !input.taskId
    || !Number.isInteger(limit) || limit < 1 || limit > 100
    || input.after !== undefined && !/^\d{1,20}$/.test(input.after)) {
    throw new LocalChatError('invalid tree layer or pagination');
  }
  if (!await localChatsSchemaAvailable()) return { items: [], nextCursor: null };
  const archiveBridge = await localFolderArchiveBridgeAvailable();
  if (input.archived && !archiveBridge) return { items: [], nextCursor: null };
  const archiveSupported = await localFolderArchiveSchemaAvailable();
  const archiveClause = archiveBridge ? ` AND f.archived_at IS ${input.archived ? 'NOT ' : ''}NULL` : '';
  const scope = [ownerSsoId, input.agentId];
  const after = input.after ?? '0';
  if (input.level === 'folders') {
    const rows = await queryWeaconRows<FolderRow>(
      `SELECT f.*, COALESCE(NULLIF(a.name, ''), a.hostname, a.agent_id) AS agent_name
         FROM weacon_local_folders f JOIN weacon_agents a ON a.agent_id = f.agent_id AND a.owner_sso_id = f.owner_sso_id
        WHERE f.owner_sso_id = ? AND f.agent_id = ? ${archiveClause} AND f.id > ?
          AND EXISTS (SELECT 1 FROM weacon_local_task_bindings b JOIN weacon_tasks t ON t.task_id = b.task_id
            WHERE b.folder_id = f.folder_id AND b.hidden_at IS NULL
              AND t.owner_sso_id = f.owner_sso_id AND t.agent_id = f.agent_id AND t.workspace_kind = 'local')
        ORDER BY f.id LIMIT ${limit + 1}`, [...scope, after],
    );
    return { items: rows.slice(0, limit).map((row) => ({ folderId: row.folder_id, agentId: row.agent_id,
      agentName: row.agent_name, name: row.display_name, cwdAbsolute: row.cwd_absolute, archivedAt: row.archived_at ?? null, archiveSupported })),
      nextCursor: rows.length > limit ? String(rows[limit - 1].id) : null };
  }
  const ancestors = `FROM weacon_local_task_bindings b
    JOIN weacon_tasks t ON t.task_id = b.task_id
    JOIN weacon_local_folders f ON f.folder_id = b.folder_id AND f.owner_sso_id = t.owner_sso_id AND f.agent_id = t.agent_id
    JOIN weacon_agents a ON a.agent_id = f.agent_id AND a.owner_sso_id = f.owner_sso_id`;
  const visible = `f.owner_sso_id = ? AND f.agent_id = ? AND f.folder_id = ?
    AND t.workspace_kind = 'local' AND b.hidden_at IS NULL ${archiveClause}`;
  if (input.level === 'branches') {
    const rows = await queryWeaconRows<TaskRow & { branch_kind: BranchKind; local_branch_name: string; chat_count: string | number }>(
      `SELECT t.*, b.branch_kind, b.branch_name AS local_branch_name,
        (SELECT COUNT(*) FROM weacon_local_chat_bindings cb
          WHERE cb.task_id = t.task_id AND cb.owner_sso_id = t.owner_sso_id AND cb.hidden_at IS NULL) AS chat_count
       ${ancestors} WHERE ${visible} AND t.id > ? ORDER BY t.id LIMIT ${limit + 1}`,
      [...scope, input.folderId, after],
    );
    return { items: rows.slice(0, limit).map(({ branch_kind, local_branch_name, chat_count, ...task }) => ({
      task, branchKind: branch_kind, branchName: local_branch_name, chatCount: Number(chat_count),
    })), nextCursor: rows.length > limit ? String(rows[limit - 1].id) : null };
  }
  const rows = await queryWeaconRows<TaskChatRow>(
    `SELECT c.* ${ancestors}
      JOIN weacon_task_chats c ON c.task_id = t.task_id AND c.owner_sso_id = t.owner_sso_id
      JOIN weacon_local_chat_bindings cb ON cb.chat_id = c.chat_id AND cb.task_id = t.task_id AND cb.owner_sso_id = t.owner_sso_id
      WHERE ${visible} AND t.task_id = ? AND c.chat_kind = 'local-chat' AND cb.hidden_at IS NULL AND c.id > ?
      ORDER BY c.id LIMIT ${limit + 1}`, [...scope, input.folderId, input.taskId, after],
  );
  return { items: await decorateLocalChats(rows.slice(0, limit)),
    nextCursor: rows.length > limit ? String(rows[limit - 1].id) : null };
}
