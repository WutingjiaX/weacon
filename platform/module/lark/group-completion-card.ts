import { sanitizeUserBotCardMarkdown } from '../user-bot-gateway/card-content.ts';
import { buildPlatformLink } from '../user-bot-gateway/card-elements.ts';
import type { GroupMessageLink } from './group-message-link.ts';

const CARD_TITLE = '群聊对话已完成';
const REPLY_BYTE_LIMIT = 12_000;
const TRUNCATION_NOTICE = '\n\n…回复较长，请回到飞书群查看完整内容。';
const SOURCE_TIME = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Prepare the same reply for the encrypted outbox and the plain-text card. */
export function prepareGroupCompletionReply(value?: string | null): string {
  if (!value) return '';
  const text = sanitizeUserBotCardMarkdown(value
    .replace(/<at\b[^>]*>([^<]*)<\/at\s*>|<at\b[^>]*>|<\/at\s*>/gi, (_tag, label?: string) => {
      const name = label?.trim().replace(/^@/, '');
      return name ? `@${name}` : '〔群成员〕';
    })
    .replace(/!\[([^\]]*)\]\((?:<[^>]*>|[^)\s]*)(?:\s+["'][^"']*["'])?\)/g, (_image, label: string) => {
      const alt = label.trim();
      return alt ? `〔图片：${alt}〕` : '〔图片〕';
    })
    .replace(/<img\b[^>]*>/gi, '〔图片〕')).trim();
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= REPLY_BYTE_LIMIT) return text;
  let end = REPLY_BYTE_LIMIT - Buffer.byteLength(TRUNCATION_NOTICE, 'utf8');
  while ((bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8').trimEnd() + TRUNCATION_NOTICE;
}

function plainText(content: string) {
  return { tag: 'plain_text', content };
}

function sourceTime(value?: string | null): string | null {
  if (!value) return null;
  const date = new Date(/^\d{13}$/.test(value) ? Number(value) : value);
  return Number.isFinite(date.getTime()) ? SOURCE_TIME.format(date) : null;
}

export function buildGroupCompletionCard(input: {
  sourceCreatedAt?: string | null;
  reply?: string | null;
  sourceLink?: GroupMessageLink | null;
  weaconUrl?: string | null;
}): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];
  const sentAt = sourceTime(input.sourceCreatedAt);
  if (sentAt) elements.push({ tag: 'div', text: plainText(`发起时间 ${sentAt}`) });
  const reply = prepareGroupCompletionReply(input.reply);
  if (reply) elements.push({ tag: 'div', text: plainText(reply) });

  const actions: Record<string, unknown>[] = [];
  if (input.sourceLink) {
    const label = input.sourceLink.kind === 'message' ? '查看原消息' : '打开飞书群';
    actions.push({ ...buildPlatformLink(input.sourceLink.url, label), type: 'primary_filled' });
  }
  if (input.weaconUrl) {
    actions.push({ ...buildPlatformLink(input.weaconUrl, '查看 Weacon 对话'), type: actions.length ? 'default' : 'primary_filled' });
  }
  if (actions.length) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: actions.map((action) => ({ tag: 'column', width: 'auto', elements: [action] })),
    });
  }
  if (!elements.length) elements.push({ tag: 'div', text: plainText('本轮已处理完成。') });

  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false, summary: { content: CARD_TITLE } },
    header: { template: 'indigo', title: plainText(CARD_TITLE) },
    body: { direction: 'vertical', elements },
  };
}
