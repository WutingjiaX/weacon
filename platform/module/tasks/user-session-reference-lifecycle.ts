import 'server-only';

import { randomUUID } from 'node:crypto';
import { withWeaconTransaction } from '../rds';
import { userSessionReferenceSchemaAvailable } from '../rds/schema';
import { scheduleUserSessionReferenceCleanup } from './user-session-reference-store';

interface DeletionChat { settings_json: string | Record<string, unknown> | null }
function deletionAttempts(chat: DeletionChat): string[] {
  const settings = typeof chat.settings_json === 'string' ? JSON.parse(chat.settings_json) as Record<string, unknown> : chat.settings_json ?? {};
  const attempts = Array.isArray(settings.userReferenceDeletionAttempts)
    ? settings.userReferenceDeletionAttempts.filter((value): value is string => typeof value === 'string') : [];
  // A pre-upgrade fence may represent a deletion whose delivery is still unknown.
  return !attempts.length && settings.userReferencesDeleting ? ['legacy'] : attempts;
}

/** Persist each attempt before dispatch; concurrent or unknown deletes keep their fence. */
export async function beginUserReferenceChatDeletion(chatId: string, options?: { deferReferenceCleanup?: boolean }): Promise<string | null> {
  if (!await userSessionReferenceSchemaAvailable()) return null;
  return withWeaconTransaction(async (tx) => {
    const chat = await tx.queryOne<DeletionChat>('SELECT settings_json FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [chatId]);
    if (!chat) return null;
    const attemptId = randomUUID();
    await tx.execute(
      `UPDATE weacon_task_chats SET settings_json = JSON_SET(COALESCE(settings_json, JSON_OBJECT()),
        '$.userReferencesDeleting', true, '$.userReferenceDeletionAttempts', JSON_EXTRACT(?, '$')) WHERE chat_id = ?`,
      [JSON.stringify([...deletionAttempts(chat), attemptId]), chatId],
    );
    if (!options?.deferReferenceCleanup) await scheduleUserSessionReferenceCleanup({ targetChatId: chatId, sourceChatId: chatId }, tx);
    return attemptId;
  });
}

/** Only for authoritative non-delivery or rejection before any native cleanup. */
export async function restoreUserReferenceChatAfterRejectedDeletion(chatId: string, attemptId: string | null): Promise<void> {
  if (!attemptId) return;
  await withWeaconTransaction(async (tx) => {
    const chat = await tx.queryOne<DeletionChat>('SELECT settings_json FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [chatId]);
    if (!chat) return;
    const attempts = deletionAttempts(chat);
    if (!attempts.includes(attemptId)) return;
    const remaining = attempts.filter((id) => id !== attemptId);
    if (remaining.length) {
      await tx.execute(
        `UPDATE weacon_task_chats SET settings_json = JSON_SET(settings_json,
          '$.userReferenceDeletionAttempts', JSON_EXTRACT(?, '$')) WHERE chat_id = ?`,
        [JSON.stringify(remaining), chatId],
      );
    } else {
      await tx.execute(
        `UPDATE weacon_task_chats SET settings_json = JSON_REMOVE(settings_json,
          '$.userReferencesDeleting', '$.userReferenceDeletionAttempts') WHERE chat_id = ?`, [chatId],
      );
    }
  });
}
