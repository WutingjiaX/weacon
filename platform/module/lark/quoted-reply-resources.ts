import 'server-only';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { canUseDevbox } from '../agents/access';
import { getUserBySsoId } from '../auth/users';
import { executeWeacon } from '../rds';
import type { TaskChatRow, TaskRow } from '../tasks/registry';
import {
  CHAT_RESOURCE_MAX_BYTES, CHAT_RESOURCE_MAX_COUNT, deleteChatResource, resolveReadyResources, uploadChatResourceBytes,
} from '../tasks/resources';
import { fileMimeType, imageFileName, readableToLimitedBuffer } from '../user-bot-gateway/attachments';
import { nativeMessageReceipts, type LarkCardInteraction } from './card-interactions';
import { larkMessageResource } from './client';
import type { QuotedReply } from './quoted-reply';

export class InvalidReply extends Error {}

export async function checkReplyAccess(row: LarkCardInteraction, chat: TaskChatRow, task: TaskRow) {
  const user = await getUserBySsoId(row.actor_sso_id);
  if (!user || task.archived_at || !['ready', 'ready_with_warnings'].includes(task.status)
    || !chat.session_id || chat.chat_kind === 'temporary-chat'
    || !await canUseDevbox(task.agent_id, { ssoId: user.sso_id, username: user.username ?? '', email: user.email ?? '' })) {
    throw new InvalidReply('本轮未发送。请打开 Weacon 检查会话状态和开发机权限。');
  }
}

async function saveProgress(row: LarkCardInteraction, quote: QuotedReply): Promise<void> {
  const input = { __quote: quote, __seen: nativeMessageReceipts(row) };
  const result = await executeWeacon(
    `UPDATE weacon_lark_card_interactions
        SET answers_json = JSON_SET(answers_json, '$.__quote.resourceIds', JSON_EXTRACT(?, '$')),
            submitting_at = CURRENT_TIMESTAMP(3)
      WHERE message_id = ? AND submission_action_id = ? AND status = 'quote_sending' AND attempt_count = ?`,
    [JSON.stringify(quote.resourceIds),
      row.message_id, row.submission_action_id, row.attempt_count],
  );
  if (!result.affectedRows) throw new Error('reply_reservation_changed');
  row.answers_json = input;
}

/** Process serially to bound memory. Keep only resource IDs across retries, never attachment bytes. */
export async function prepareQuotedResources(row: LarkCardInteraction, quote: QuotedReply) {
  const refs = quote.parts.flatMap(part => part.attachments);
  if (refs.length > CHAT_RESOURCE_MAX_COUNT) throw new InvalidReply('本轮未发送，请减少附件后重试。');
  const imagesOnly = row.provider === 'pi' || row.provider === 'dsh';
  const filesUnsupported = '本轮未发送。此 AI Agent 仅支持图片附件，请移除文件后重新回复。';
  if (imagesOnly && refs.some(ref => ref.type === 'file')) throw new InvalidReply(filesUnsupported);
  for (const ref of refs.slice(quote.resourceIds.length)) {
    const response = await larkMessageResource(ref.messageId, ref.fileKey, ref.type);
    if (!response.body) throw new Error('empty_resource');
    if (Number(response.headers.get('content-length')) > CHAT_RESOURCE_MAX_BYTES) {
      await response.body.cancel();
      throw new InvalidReply('本轮未发送。单个附件不能超过 10 MB，请调整后重新回复。');
    }
    const stream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
    const bytes = await readableToLimitedBuffer(stream, ref.type);
    // A generic Content-Type is common. Let the DevBox inspect the bytes rather than assuming PNG.
    const mimeType = fileMimeType(Object.fromEntries(response.headers));
    const resource = await uploadChatResourceBytes(row.actor_sso_id, row.chat_id, {
      bytes, mimeType, fileName: imageFileName(ref, mimeType),
    });
    quote.resourceIds.push(resource.resourceId);
    await saveProgress(row, quote);
  }
  const resources = await resolveReadyResources(row.actor_sso_id, row.chat_id, quote.resourceIds);
  if (resources.length !== refs.length) throw new Error('missing_reply_attachment');
  if (resources.some((item, index) => refs[index].type === 'image' && item.kind !== 'image')) {
    throw new InvalidReply('本轮未发送。无法识别图片，请换用 PNG、JPEG、GIF 或 WebP 后重试。');
  }
  if (imagesOnly && resources.some(item => item.kind !== 'image')) throw new InvalidReply(filesUnsupported);
  return resources.map(({ resourceId, kind }) => ({ resourceId, kind }));
}

/** Called only on a definite rejection. Unknown receipts may still reference these resources. */
export async function discardQuotedResources(row: LarkCardInteraction, quote: QuotedReply): Promise<void> {
  await Promise.allSettled(quote.resourceIds.map(id => deleteChatResource(row.actor_sso_id, row.chat_id, id)));
}
