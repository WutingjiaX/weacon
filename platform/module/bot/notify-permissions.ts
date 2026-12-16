import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureTargetNotifySchema } from '../rds/schema';
import { TargetNotifyError, MAIN_BOT_PERMISSION_ERROR } from './notify-target';

const KEY = 'main_bot_notify_permissions';
interface Entry { id: number; ssoId: string }
interface Setting { setting_value: string; updated_by_sso_id: string; updated_at: string }
export interface NotifyPermissions { userIds: number[]; version: string; updatedBy: string | null; updatedAt: string | null }
const EMPTY = JSON.stringify({ revision: 'initial', users: [] });
function parse(raw: string): { revision: string; users: Entry[] } {
  const data = JSON.parse(raw) as { revision: string; users: Entry[] };
  if (!data || !Array.isArray(data.users) || typeof data.revision !== 'string') throw new Error('主 Bot 通知权限配置损坏');
  return data;
}
const versionOf = (raw: string) => createHash('sha256').update(raw).digest('hex');
export async function getNotifyPermissions(): Promise<NotifyPermissions> {
  await ensureTargetNotifySchema();
  const row = await queryOneWeaconRow<Setting>('SELECT setting_value, updated_by_sso_id, updated_at FROM weacon_platform_settings WHERE setting_key = ?', [KEY]);
  const raw = row?.setting_value ?? EMPTY;
  const entries = parse(raw).users;
  const users = entries.length ? await queryWeaconRows<{ id: number; sso_id: string }>(
    `SELECT id, sso_id FROM weacon_users WHERE id IN (${entries.map(() => '?').join(',')})`, entries.map((u) => u.id)) : [];
  return { userIds: users.filter((u) => entries.some((e) => Number(u.id) === e.id && u.sso_id === e.ssoId)).map((u) => Number(u.id)),
    version: versionOf(raw), updatedBy: row?.updated_by_sso_id ?? null, updatedAt: row?.updated_at ?? null };
}
export async function updateNotifyPermissions(rawIds: unknown, expectedVersion: unknown, actor: string): Promise<NotifyPermissions> {
  await ensureTargetNotifySchema();
  if (!Array.isArray(rawIds) || rawIds.length > 10000 || rawIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new TargetNotifyError(400, 'INVALID_PERMISSION_USERS', 'userIds 必须是已注册用户 ID 数组');
  }
  const ids = [...new Set(rawIds as number[])].sort((a, b) => a - b);
  await withWeaconTransaction(async (tx) => {
    await tx.execute(`INSERT INTO weacon_platform_settings (setting_key, setting_value, updated_by_sso_id)
      VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE setting_key = setting_key`, [KEY, EMPTY, actor]);
    const [setting] = await tx.query<Setting>('SELECT setting_value FROM weacon_platform_settings WHERE setting_key = ? FOR UPDATE', [KEY]);
    if (!setting || versionOf(setting.setting_value) !== expectedVersion) throw new TargetNotifyError(409, 'PERMISSION_VERSION_CONFLICT', '权限配置已被修改，请刷新后重试');
    const users = ids.length ? await tx.query<{ id: number; sso_id: string }>(
      `SELECT id, sso_id FROM weacon_users WHERE id IN (${ids.map(() => '?').join(',')}) FOR UPDATE`, ids) : [];
    if (users.length !== ids.length) throw new TargetNotifyError(400, 'PERMISSION_USER_NOT_FOUND', '选择的用户已不存在，请刷新后重试');
    const usersById = new Map(users.map((u) => [Number(u.id), u.sso_id]));
    const next = JSON.stringify({ revision: randomUUID(), users: ids.map((id) => ({ id, ssoId: usersById.get(id)! })) });
    await tx.execute(`UPDATE weacon_platform_settings SET setting_value = ?, updated_by_sso_id = ? WHERE setting_key = ?`, [next, actor, KEY]);
  });
  return getNotifyPermissions();
}
export async function hasMainBotNotifyPermission(ssoId: string): Promise<boolean> {
  await ensureTargetNotifySchema();
  const row = await queryOneWeaconRow<Setting>('SELECT setting_value FROM weacon_platform_settings WHERE setting_key = ?', [KEY]);
  const entry = row ? parse(row.setting_value).users.find((u) => u.ssoId === ssoId) : null;
  if (!entry) return false;
  return Boolean(await queryOneWeaconRow('SELECT id FROM weacon_users WHERE id = ? AND sso_id = ?', [entry.id, ssoId]));
}
export async function requireMainBotNotifyPermission(ssoId: string): Promise<void> {
  if (!await hasMainBotNotifyPermission(ssoId)) throw new TargetNotifyError(403, 'MAIN_BOT_NOTIFY_FORBIDDEN', MAIN_BOT_PERMISSION_ERROR);
}
