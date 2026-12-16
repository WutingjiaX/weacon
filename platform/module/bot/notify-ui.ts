// Keep this wire contract in sync with platform/module/bot/notify-ui.ts.
// The two packages ship independently; contract tests exercise both parsers.
export const HEADER_COLORS = ['blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange',
  'red', 'carmine', 'violet', 'purple', 'indigo', 'grey', 'default'] as const;
export const TAG_COLORS = ['neutral', 'blue', 'green', 'yellow', 'orange', 'red', 'purple', 'indigo'] as const;
export const TEXT_COLORS = ['default', 'grey', 'blue', 'green', 'orange', 'red', 'purple'] as const;

export interface NotifyUi {
  header?: {
    color?: typeof HEADER_COLORS[number];
    subtitle?: string;
    icon?: { type: 'standard'; token: string } | { type: 'image'; key: string };
    tags?: Array<{ text: string; color: typeof TAG_COLORS[number] }>;
  };
  body?: {
    format?: 'markdown' | 'plain';
    size?: 'small' | 'normal' | 'large';
    align?: 'left' | 'center' | 'right';
    color?: typeof TEXT_COLORS[number];
  };
}

function object(value: unknown, path: string, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} must be an object`);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new Error(`${path}.${key} is not supported`);
  }
  return record;
}

function text(value: unknown, path: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || Array.from(value.trim()).length > max) {
    throw new Error(`${path} must contain 1-${max} characters`);
  }
  return value.trim();
}

function choice<T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) {
    throw new Error(`${path} must be one of: ${values.join(', ')}`);
  }
  return value as T;
}

export function validateNotifyUiFormat(ui: NotifyUi): void {
  if (ui.body?.color !== undefined && (ui.body.format ?? 'markdown') !== 'plain') {
    throw new Error('ui.body.color requires body format plain');
  }
}

// CLI validates individual fields before merging overrides, then checks combinations.
export function parseNotifyUi(raw: unknown, checkFormat = true): NotifyUi {
  const input = object(raw, 'ui', ['header', 'body']);
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > 8 * 1024) throw new Error('ui must not exceed 8 KiB');
  const ui: NotifyUi = {};
  if (input.header !== undefined) {
    const header = object(input.header, 'ui.header', ['color', 'subtitle', 'icon', 'tags']);
    ui.header = {};
    if (header.color !== undefined) ui.header.color = choice(header.color, 'ui.header.color', HEADER_COLORS);
    if (header.subtitle !== undefined) ui.header.subtitle = text(header.subtitle, 'ui.header.subtitle', 120);
    if (header.icon !== undefined) {
      const icon = object(header.icon, 'ui.header.icon', ['type', 'token', 'key']);
      if (icon.type === 'standard') {
        if ('key' in icon) throw new Error('ui.header.icon.key requires type image');
        const token = text(icon.token, 'ui.header.icon.token', 128);
        if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('ui.header.icon.token is invalid');
        ui.header.icon = { type: 'standard', token };
      } else if (icon.type === 'image') {
        if ('token' in icon) throw new Error('ui.header.icon.token requires type standard');
        const key = text(icon.key, 'ui.header.icon.key', 256);
        if (!/^img_[A-Za-z0-9_-]+$/.test(key)) throw new Error('ui.header.icon.key must be an uploaded image key');
        ui.header.icon = { type: 'image', key };
      } else throw new Error('ui.header.icon.type must be standard or image');
    }
    if (header.tags !== undefined) {
      if (!Array.isArray(header.tags) || header.tags.length > 3) throw new Error('ui.header.tags must contain 0-3 items');
      ui.header.tags = header.tags.map((value, index) => {
        const path = `ui.header.tags[${index}]`;
        const tag = object(value, path, ['text', 'color']);
        return { text: text(tag.text, `${path}.text`, 20), color: choice(tag.color, `${path}.color`, TAG_COLORS) };
      });
    }
  }
  if (input.body !== undefined) {
    const body = object(input.body, 'ui.body', ['format', 'size', 'align', 'color']);
    ui.body = {};
    if (body.format !== undefined) ui.body.format = choice(body.format, 'ui.body.format', ['markdown', 'plain'] as const);
    if (body.size !== undefined) ui.body.size = choice(body.size, 'ui.body.size', ['small', 'normal', 'large'] as const);
    if (body.align !== undefined) ui.body.align = choice(body.align, 'ui.body.align', ['left', 'center', 'right'] as const);
    if (body.color !== undefined) ui.body.color = choice(body.color, 'ui.body.color', TEXT_COLORS);
  }
  if (checkFormat) validateNotifyUiFormat(ui);
  return ui;
}

export function parseNotifyUiForChannel(raw: unknown, channel: unknown): NotifyUi | undefined {
  if (raw === undefined) return undefined;
  if (channel === 'platform') throw new Error('notification UI cannot be used with --channel platform');
  return parseNotifyUi(raw);
}
