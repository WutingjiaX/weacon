import type { GroupHistoryItem } from './attachment-policy.ts';
import type { BotAttachmentRef } from './resource-refs.ts';

export interface QuotedResources {
  appId: string;
  attachments: BotAttachmentRef[];
}

type Fields = Record<string, unknown>;
function object(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function localized(value: unknown): unknown {
  const locales = object(value);
  return locales.zh_cn ?? locales.en_us ?? locales.ja_jp ?? value;
}

type Resource = (label: string, key: unknown, type: 'image' | 'file', name?: string) => string;
function resourceCollector(item: GroupHistoryItem, quote?: QuotedResources): Resource {
  return (label, key, type, name) => {
    const title = name ? `${label} ${name}` : label;
    if (!quote) return `[${title}]`;
    if (!item.message_id || !/^[a-zA-Z0-9_-]{1,128}$/.test(item.message_id)
      || typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,512}$/.test(key)) {
      return `[${title}，飞书未提供可用资源标识]`;
    }
    let ref = quote.attachments.find((entry) => entry.messageId === item.message_id && entry.fileKey === key);
    if (!ref) {
      ref = { messageId: item.message_id, fileKey: key, type, ...(name ? { fileName: name } : {}) };
      if (item.upper_message_id || item.msg_type === 'interactive') {
        // Only a verified app sender can use the same Bot's own upload endpoint.
        const botUpload = Boolean(quote.appId && item.sender?.sender_type === 'app'
          && item.sender.id_type === 'app_id' && item.sender.id === quote.appId);
        ref.quotedPart = { index: quote.attachments.length + 1, botUpload };
      }
      quote.attachments.push(ref);
    }
    return ref.quotedPart ? `[${title}，引用附件 #${ref.quotedPart.index}]` : `[${title}]`;
  };
}

// Traverse visible Card 1.0/2.0 fields only. Do not visit callbacks, form values, URLs or arbitrary JSON.
function cardText(card: Fields, resource: Resource): string {
  const lines: string[] = [];
  function visit(value: unknown, depth = 0) {
    if (depth > 16 || value == null) return;
    if (typeof value === 'string') {
      if (value.trim() && lines.at(-1) !== value) lines.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) visit(child, depth + 1);
      return;
    }
    const node = object(value);
    const child = (v: unknown) => visit(v, depth + 1);
    if (node.tag === 'img' || node.tag === 'image') {
      child(resource('图片', node.img_key ?? node.image_key, 'image'));
      child(node.alt);
      return;
    }
    if (node.tag === 'img_combination' && Array.isArray(node.img_list)) {
      for (const image of node.img_list) child(resource('图片', object(image).img_key, 'image'));
      return;
    }
    if (node.tag === 'file' || node.tag === 'media' || node.tag === 'audio') {
      child(resource('文件', node.file_key, 'file', string(node.file_name)));
      return;
    }
    if (node.tag === 'table' && Array.isArray(node.columns) && Array.isArray(node.rows)) {
      const columns = node.columns.map(object);
      child(columns.map((col) => string(col.display_name) || string(col.name)).join(' | '));
      for (const row of node.rows) {
        child(columns.map((col) => {
          const cell = object(row)[string(col.name)];
          return typeof cell === 'number' || typeof cell === 'boolean' ? String(cell) : string(cell);
        }).join(' | '));
      }
      return;
    }
    for (const field of ['header', 'title', 'subtitle', 'text', 'content', 'body', 'elements', 'fields',
      'columns', 'actions', 'label', 'options', 'summary']) {
      if (field in node) child(node[field]);
    }
    if (node.i18n_content) child(localized(node.i18n_content));
    if (node.i18n_elements) child(localized(node.i18n_elements));
  }
  visit(card);
  return lines.join('\n');
}

function readCard(item: GroupHistoryItem, resource: Resource): string {
  let fallback = '';
  for (const raw of [item.body?.content_v2, item.body?.content]) {
    if (!raw) continue;
    let data;
    try { data = JSON.parse(raw); } catch { continue; }
    const card = object(localized(data));
    const text = cardText(card, resource).trim();
    if (!text) continue;
    if (!card.header && !card.body && !card.elements && !card.i18n_elements) {
      fallback ||= text;
      continue;
    }
    return '[消息卡片]\n' + text;
  }
  return fallback ? '[消息卡片]\n' + fallback : '[消息卡片，飞书未返回可读正文]';
}

/** Without a quote collector this is the text-only rendering used by history and standalone forwards. */
export function forwardedBody(item: GroupHistoryItem, quote?: QuotedResources): string {
  if (item.msg_type === 'merge_forward') return '[嵌套合并转发]';
  const resource = resourceCollector(item, quote);
  if (quote && item.msg_type === 'interactive') return readCard(item, resource);
  const raw = item.body?.content || item.body?.content_v2;
  if (!raw) return '[无可读正文]';
  let body: Fields;
  try { body = object(localized(JSON.parse(raw))); }
  catch { return item.msg_type === 'text' ? raw : '[无可读正文]'; }
  if (item.msg_type === 'image') return resource('图片', body.image_key, 'image');
  if (item.msg_type === 'file') return resource('文件', body.file_key, 'file', string(body.file_name));
  if (item.msg_type === 'audio') return resource('语音', body.file_key, 'file', string(body.file_name) || 'audio.opus');
  if (item.msg_type === 'media') return resource('视频', body.file_key, 'file', string(body.file_name) || 'video.mp4');
  if (item.msg_type !== 'post' && typeof body.text === 'string') {
    const names = new Map(item.mentions?.map(({ key, name }) => [key, name]));
    return body.text.replace(/@_user_\d+\b/g, (key) => names.get(key) ? '@' + names.get(key) : key);
  }
  if (item.msg_type === 'post') {
    const lines: string[] = body.title ? [string(body.title)] : [];
    for (const line of Array.isArray(body.content) ? body.content : []) {
      if (!Array.isArray(line)) continue;
      lines.push(line.map((element) => {
        const part = object(element);
        if (part.tag === 'img') return resource('图片', part.image_key, 'image');
        if (part.tag === 'file') return resource('文件', part.file_key, 'file', string(part.file_name));
        if (part.tag === 'media') return resource('视频', part.file_key, 'file', string(part.file_name) || 'video.mp4');
        if (part.tag === 'audio') return resource('语音', part.file_key, 'file', string(part.file_name) || 'audio.opus');
        if (part.tag === 'at') return '@' + (string(part.user_name) || string(part.user_id) || '用户');
        if (part.tag === 'a' && part.href) return string(part.text) + ' ' + string(part.href);
        return string(part.text);
      }).join(''));
    }
    if (lines.length) return lines.join('\n');
  }
  if (quote) {
    const details = ['title', 'summary', 'name', 'description', 'address', 'latitude', 'longitude',
      'start_time', 'end_time', 'file_name', 'user_name', 'chat_name']
      .map((key) => typeof body[key] === 'number' ? String(body[key]) : string(body[key])).filter(Boolean);
    if (details.length) return details.join(' · ');
    if (item.msg_type === 'sticker') return '[表情包，飞书不支持下载]';
  }
  return `[${item.msg_type || '未知类型'}消息]`;
}
