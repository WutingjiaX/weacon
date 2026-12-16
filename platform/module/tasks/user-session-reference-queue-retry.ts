import 'server-only';
import { queryOneWeaconRow, withWeaconTransaction } from '../rds';
import type { ChatMessageQueueRow, QueuedChatPayload } from './chat-message-queue';
import { prepareUserSessionReference, resolveUserSessionReferences } from './user-session-references';
import { markUserSessionReferencesUsed } from './user-session-reference-store';
import { pruneChatMentions } from '../../app/lib/chatMentions.mjs';

/** Only a proven pre-dispatch preparation failure may replace the frozen references. */
export async function retryUserReferenceQueueMessage(ownerSsoId: string, chatId: string, messageId: string): Promise<boolean | null> {
  const row = await queryOneWeaconRow<ChatMessageQueueRow>(
    `SELECT * FROM weacon_chat_message_queue WHERE owner_sso_id = ? AND chat_id = ? AND message_id = ?
      AND status = 'failed' AND dispatched_at IS NULL AND completed_at IS NULL AND last_error LIKE 'user-references:%'`,
    [ownerSsoId, chatId, messageId],
  );
  if (!row) return null;
  const original: QueuedChatPayload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json;
  const mentions = pruneChatMentions(original.text, original.mentions ?? []);
  const users = mentions.filter((item) => item.kind === 'user' && item.userId);
  if (!users.length) return null;
  const actorSsoId = original.userReferenceActorSsoId ?? ownerSsoId;
  const prepared = await Promise.all(users.map(async (mention) => {
    const ref = await prepareUserSessionReference(actorSsoId, chatId, mention.userId!);
    return { ...mention, referenceId: ref.id };
  }));
  const resolved = await resolveUserSessionReferences({ actorSsoId, chatId, mentions: prepared, allowPreparing: true });
  return withWeaconTransaction(async (tx) => {
    const current = await tx.queryOne<ChatMessageQueueRow>(
      'SELECT * FROM weacon_chat_message_queue WHERE id = ? AND owner_sso_id = ? AND chat_id = ? FOR UPDATE',
      [row.id, ownerSsoId, chatId],
    );
    const currentPayload = typeof current?.payload_json === 'string' ? JSON.parse(current.payload_json) : current?.payload_json;
    if (!current || current.status !== 'failed' || current.dispatched_at || current.completed_at || !current.last_error?.startsWith('user-references:')
      || JSON.stringify(currentPayload) !== JSON.stringify(original)) return false;
    if (original.messageSource === 'cli' && original.submittedBySsoId) {
      await (await import('./chat-operation-requests')).assertChatQueueOperationOpen({ actorSsoId: original.submittedBySsoId, chatId, messageId }, tx);
    }
    await markUserSessionReferencesUsed(resolved.map((item) => item.referenceId), chatId, tx, true);
    await tx.execute(
      "UPDATE weacon_chat_message_queue SET status = 'queued', last_error = NULL, payload_json = ? WHERE id = ?",
      [JSON.stringify({ ...original, mentions: [...mentions.filter((item) => item.kind !== 'user'), ...resolved] }), row.id],
    );
    return true;
  });
}
