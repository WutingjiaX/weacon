import type { BotAttachmentRef } from '../user-bot-gateway/resource-refs';

/** Only values extracted from a verified im.message.receive_v1 envelope enter the batch. */
export interface QuotedMessage {
  parentId: string;
  chatId: string;
  sender: string;
  messageId: string;
  createdAt: number;
  text: string;
  attachments: BotAttachmentRef[];
  error?: string;
}

export interface QuotedReply {
  chatId: string;
  parts: Pick<QuotedMessage, 'createdAt' | 'text' | 'attachments'>[];
  error?: string;
  resourceIds: string[];
}

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const UNSUPPORTED = '本轮未发送。请直接回复完成卡片，发送文字、图片或文件。';
const BAD_ATTACHMENT = '本轮未发送。无法识别附件，请重新引用卡片发送。';

export function parseQuotedMessage(event: unknown): QuotedMessage | null {
  const sender = fields(fields(event).sender);
  const message = fields(fields(event).message);
  if (sender.sender_type !== 'user' || message.chat_type !== 'p2p') return null;
  const openId = string(fields(sender.sender_id).open_id);
  const parentId = string(message.parent_id);
  const chatId = string(message.chat_id);
  const messageId = string(message.message_id);
  if (![openId, parentId, chatId, messageId].every(id => /^[a-zA-Z0-9_-]{1,128}$/.test(id))) return null;
  const result: QuotedMessage = {
    parentId, chatId, sender: openId, messageId, createdAt: Number(message.create_time) || 0,
    text: '', attachments: [],
  };
  const attachment = (item: Fields, type: BotAttachmentRef['type']) => {
    const fileKey = string(type === 'image' ? item.image_key : item.file_key);
    if (!/^[a-zA-Z0-9_-]{1,512}$/.test(fileKey)) { result.error = BAD_ATTACHMENT; return; }
    if (result.attachments.some(ref => ref.fileKey === fileKey)) return;
    const fileName = string(item.file_name).replace(/[\r\n\0]/g, '_').trim().slice(0, 255);
    result.attachments.push({ type, fileKey, messageId, ...(fileName ? { fileName } : {}) });
  };
  let content: Fields;
  try { content = fields(JSON.parse(string(message.content))); }
  catch { return { ...result, error: UNSUPPORTED }; }
  switch (message.message_type) {
    case 'text': result.text = string(content.text); break;
    case 'image': case 'file': attachment(content, message.message_type); break;
    case 'post': {
      // Received posts are usually flattened. For a localized post consume a single rendition.
      const post = Array.isArray(content.content) ? content : fields(content.zh_cn ?? content.en_us ?? Object.values(content)[0]);
      const lines = string(post.title) ? [string(post.title)] : [];
      if (!Array.isArray(post.content)) return { ...result, error: UNSUPPORTED };
      for (const line of post.content) {
        if (!Array.isArray(line)) return { ...result, error: UNSUPPORTED };
        let text = '';
        for (const node of line) {
          const item = fields(node);
          switch (item.tag) {
            case 'img': attachment(item, 'image'); break;
            case 'file': attachment(item, 'file'); break;
            case 'a': {
              const href = string(item.href);
              const label = string(item.text);
              text += label && href && label !== href ? `[${label}](${href})` : label || href;
              break;
            }
            case 'at': text += '@' + (string(item.user_name) || string(item.name)); break;
            case 'emotion': text += string(item.emoji_type); break;
            case 'text': case 'md': case 'code_block': text += string(item.text); break;
            case 'hr': text += '\n'; break;
            default: result.error = UNSUPPORTED;
          }
        }
        lines.push(text);
      }
      result.text = lines.join('\n');
      break;
    }
    default: result.error = UNSUPPORTED;
  }
  result.text = result.text.trim();
  if (!result.text && !result.attachments.length) result.error ??= UNSUPPORTED;
  return result;
}

export function appendQuotedMessage(
  batch: QuotedReply, message: QuotedMessage, attachmentLimit: number,
): void {
  if (batch.error) return;
  const { createdAt, text, attachments } = message;
  batch.parts.push({ createdAt, text, attachments });
  batch.parts.sort((a, b) => a.createdAt - b.createdAt);
  if (message.error) batch.error = message.error;
  else if (batch.parts.flatMap(part => part.attachments).length > attachmentLimit) {
    batch.error = `本轮未发送。每轮最多 ${attachmentLimit} 个附件，请减少附件后重新回复。`;
  } else if (quotedText(batch).length > 32_000) {
    batch.error = '本轮未发送。文字最多 32000 个字符，请缩短后重新回复。';
  }
  if (batch.error) batch.parts = [];
}

export function quotedText(batch: QuotedReply): string {
  return batch.parts.map(part => part.text).filter(Boolean).join('\n');
}
