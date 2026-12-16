import type { NotifyUi } from '../bot/notify-ui.ts';

export interface AgentNotificationCardInput {
  title: string;
  message: string;
  level: 'info' | 'success' | 'warning' | 'error';
  devboxName: string;
  ui?: NotifyUi;
}

export function buildNotificationHeader(title: string, level: AgentNotificationCardInput['level'], ui?: NotifyUi): Record<string, unknown> {
  const templates = { info: 'blue', success: 'green', warning: 'orange', error: 'red' } as const;
  const header = ui?.header;
  return {
    template: header?.color ?? templates[level],
    title: { tag: 'plain_text', content: title || 'Weacon notification' },
    ...(header?.subtitle ? { subtitle: { tag: 'plain_text', content: header.subtitle } } : {}),
    ...(header?.icon ? { icon: header.icon.type === 'standard'
      ? { tag: 'standard_icon', token: header.icon.token }
      : { tag: 'custom_icon', img_key: header.icon.key } } : {}),
    ...(header?.tags ? { text_tag_list: header.tags.map((tag) => ({
      tag: 'text_tag', text: { tag: 'plain_text', content: tag.text }, color: tag.color,
    })) } : {}),
  };
}

export function buildNotificationBody(message: string, ui?: NotifyUi): Record<string, unknown> {
  const body = ui?.body;
  const sizes = { small: 'notation', normal: 'normal', large: 'heading' } as const;
  const style = {
    ...(body?.size ? { text_size: sizes[body.size] } : {}),
    ...(body?.align ? { text_align: body.align } : {}),
  };
  if (body?.format === 'plain') {
    return { tag: 'div', text: { tag: 'plain_text', content: message, ...style,
      ...(body.color ? { text_color: body.color } : {}) } };
  }
  return { tag: 'markdown', content: message, ...style };
}

export function buildAgentNotificationCard(input: AgentNotificationCardInput): Record<string, unknown> {
  const chars = Array.from(input.title.trim());
  const title = chars.length <= 20 ? chars.join('') : `${chars.slice(0, 20).join('')}...`;
  let message = '';
  let bytes = 0;
  let truncated = false;
  for (const char of input.message.trim()) {
    bytes += Buffer.byteLength(char, 'utf8');
    if (bytes > 12_000) { truncated = true; break; }
    message += char;
  }
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `Weacon · ${input.title}` } },
    header: buildNotificationHeader(title, input.level, input.ui),
    body: {
      direction: 'vertical',
      elements: [
        buildNotificationBody(message || '（无正文）', input.ui),
        { tag: 'markdown', content: `来源：**${input.devboxName}**${truncated ? '\n\n（内容已截断）' : ''}` },
      ],
    },
  };
}
