import { parseNotifyUi, parseNotifyUiForChannel, type NotifyUi } from './notify-ui.js';

export interface NotifyUiOptions {
  uiJson?: string;
  headerColor?: string;
  subtitle?: string;
  bodyFormat?: string;
}

export function resolveNotifyUiOptions(opts: NotifyUiOptions, channel: string): NotifyUi | undefined {
  if ([opts.uiJson, opts.headerColor, opts.subtitle, opts.bodyFormat].every((value) => value === undefined)) return undefined;
  let raw: unknown = {};
  if (opts.uiJson !== undefined) {
    if (Buffer.byteLength(opts.uiJson, 'utf8') > 8 * 1024) throw new Error('--ui-json must not exceed 8 KiB');
    try { raw = JSON.parse(opts.uiJson); } catch { throw new Error('--ui-json must be valid JSON'); }
  }
  const ui = parseNotifyUi(raw, false);
  if (opts.headerColor !== undefined || opts.subtitle !== undefined) {
    ui.header = { ...ui.header,
      ...(opts.headerColor === undefined ? {} : { color: opts.headerColor as NonNullable<NotifyUi['header']>['color'] }),
      ...(opts.subtitle === undefined ? {} : { subtitle: opts.subtitle }),
    };
  }
  if (opts.bodyFormat !== undefined) ui.body = { ...ui.body, format: opts.bodyFormat as NonNullable<NotifyUi['body']>['format'] };
  return parseNotifyUiForChannel(ui, channel);
}
