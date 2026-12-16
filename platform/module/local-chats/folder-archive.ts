import 'server-only';
import { queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { localFolderArchiveBridgeAvailable, localFolderArchiveSchemaAvailable } from '../rds/schema';
import { LocalChatError } from './protocol';

/** Pure platform metadata: no Agent action, native deletion or worktree cleanup. */
export async function archiveLocalFolder(ownerSsoId: string, folderId: string) {
  if (!await localFolderArchiveSchemaAvailable()) {
    throw new LocalChatError('目录归档尚未启用，请先完成平台数据库升级', 409, 'LOCAL_FOLDER_ARCHIVE_NOT_READY');
  }
  return withWeaconTransaction(async (tx) => {
    const folder = await tx.queryOne<{ agent_id: string }>(
      'SELECT agent_id FROM weacon_local_folders WHERE folder_id = ? AND owner_sso_id = ?', [folderId, ownerSsoId],
    );
    if (!folder) throw new LocalChatError('目录不存在或无权操作', 404);
    // Same first lock as registration: racing sessions belong wholly before or after the archive.
    const agent = await tx.queryOne<{ owner_sso_id: string }>(
      'SELECT owner_sso_id FROM weacon_agents WHERE agent_id = ? FOR UPDATE', [folder.agent_id],
    );
    if (!agent || agent.owner_sso_id !== ownerSsoId) throw new LocalChatError('目录不存在或无权操作', 404);
    await tx.execute(
      `UPDATE weacon_local_folders SET archived_at = COALESCE(archived_at, CURRENT_TIMESTAMP(3))
        WHERE folder_id = ? AND owner_sso_id = ? AND agent_id = ?`, [folderId, ownerSsoId, folder.agent_id],
    );
    return tx.queryOne<{ folderId: string; archivedAt: string }>(
      'SELECT folder_id AS folderId, archived_at AS archivedAt FROM weacon_local_folders WHERE folder_id = ?', [folderId],
    );
  });
}

/** Receipts/history remain readable; only initiating platform control is fenced. */
export async function isLocalFolderArchived(ownerSsoId: string, folderId: string): Promise<boolean> {
  if (!await localFolderArchiveBridgeAvailable()) return false;
  return Boolean(await queryOneWeaconRow(
    'SELECT folder_id FROM weacon_local_folders WHERE folder_id = ? AND owner_sso_id = ? AND archived_at IS NOT NULL',
    [folderId, ownerSsoId],
  ));
}
