// Shared wire contract; keep Agent and Platform copies aligned.
import { parseNotifyUiForChannel, type NotifyUi } from './notify-ui.ts';

export const MAIN_BOT_PERMISSION_ERROR = '你暂未开通主 Bot 通知权限，请联系平台管理员开通白名单权限。';
export const TARGET_NOTIFY_TTL_MS = 10 * 60 * 1000;
export class TargetNotifyError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export interface TargetNotifyInput {
  eventId: string;
  createdAt: string;
  targetUsersEmail: string[];
  title: string;
  message: string;
  level: 'info' | 'success' | 'warning' | 'error';
  channel: 'bot';
  ui?: NotifyUi;
}
export function validateNotifyEventId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new TargetNotifyError(400, 'INVALID_EVENT_ID', 'eventId 必须是 UUID');
  }
  return value.toLowerCase();
}
export function normalizeTargetEmails(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 50 || value.some((v) => typeof v !== 'string')) {
    throw new TargetNotifyError(400, 'INVALID_TARGET_EMAILS', 'targetUsersEmail 必须包含 1–50 个邮箱');
  }
  const emails = [...new Set(value.flatMap((v: string) => v.split(',')).map((v) => v.trim().toLowerCase()))].sort();
  if (!emails.length || emails.length > 50) throw new TargetNotifyError(400, 'INVALID_TARGET_EMAILS', '每次最多通知 50 个邮箱');
  const invalid = emails.filter((v) => v.length > 254 || !/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(v));
  if (invalid.length) throw new TargetNotifyError(400, 'INVALID_TARGET_EMAILS', `邮箱格式错误：${invalid.join(', ')}`);
  return emails;
}
export function validateTargetNotify(value: unknown): TargetNotifyInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TargetNotifyError(400, 'INVALID_NOTIFY', '通知必须是对象');
  const raw = value as Record<string, unknown>;
  if (raw.botId !== undefined || raw.botid !== undefined) throw new TargetNotifyError(400, 'MAIN_BOT_ONLY', 'targetUsersEmail 暂时只支持主 Bot，不支持 User Bot。');
  if (['groupId', 'groupid', 'chatId', 'chatid', 'formJson', 'interaction'].some((k) => raw[k] !== undefined)) {
    throw new TargetNotifyError(400, 'MAIN_BOT_DM_ONLY', 'targetUsersEmail 仅支持主 Bot 私聊普通通知，不支持群聊或表单。');
  }
  if (raw.channel !== undefined && raw.channel !== 'bot') throw new TargetNotifyError(400, 'MAIN_BOT_CHANNEL_ONLY', 'targetUsersEmail 请使用 --channel bot');
  const allowed = new Set(['eventId', 'createdAt', 'targetUsersEmail', 'title', 'message', 'level', 'channel', 'ui']);
  if (Object.keys(raw).some((k) => !allowed.has(k))) throw new TargetNotifyError(400, 'INVALID_NOTIFY', '包含不支持的通知字段');
  const title = raw.title === undefined ? 'Weacon notification' : typeof raw.title === 'string' ? raw.title.trim() : '';
  const message = typeof raw.message === 'string' ? raw.message.trim() : '';
  if (!title || title.length > 120 || !message || message.length > 4000) throw new TargetNotifyError(400, 'INVALID_NOTIFY', '标题需为 1–120 字符，正文需为 1–4000 字符');
  const level = raw.level ?? 'info';
  if (typeof level !== 'string' || !['info', 'success', 'warning', 'error'].includes(level)) throw new TargetNotifyError(400, 'INVALID_NOTIFY', '通知级别无效');
  if (typeof raw.createdAt !== 'string' || !Number.isFinite(Date.parse(raw.createdAt))) throw new TargetNotifyError(400, 'INVALID_NOTIFY', 'createdAt 无效');
  let ui: NotifyUi | undefined;
  try { ui = parseNotifyUiForChannel(raw.ui, 'bot'); }
  catch (error) { throw new TargetNotifyError(400, 'INVALID_NOTIFY_UI', error instanceof Error ? error.message : '通知样式无效'); }
  return { eventId: validateNotifyEventId(raw.eventId), createdAt: new Date(raw.createdAt).toISOString(),
    targetUsersEmail: normalizeTargetEmails(raw.targetUsersEmail), title, message,
    level: level as TargetNotifyInput['level'], channel: 'bot', ...(ui ? { ui } : {}) };
}
export function targetNotifyExpired(createdAt: string, now = Date.now()): boolean {
  return Date.parse(createdAt) <= now - TARGET_NOTIFY_TTL_MS;
}
export function targetNotifyStatus(statuses: string[]): string {
  if (statuses.some((s) => s === 'pending' || s === 'sending')) return 'queued';
  if (statuses.every((s) => s === 'sent')) return 'sent';
  if (statuses.some((s) => s === 'sent')) return 'partial_failed';
  if (statuses.every((s) => s === 'expired')) return 'expired';
  return 'failed';
}
