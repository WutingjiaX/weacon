import 'server-only';
import crypto from 'node:crypto';
import { executeWeacon as execute, queryOneWeaconRow as queryOne } from '../rds';

// ── DevBox 临时绑定 key ──
//
// 平台在「新增 DevBox」时给当前用户签发一个一次性、10 分钟有效期的 key
// （createDevboxKey）。用户拿它在开发机跑 `weacon-cli start -b <url> --auth <key>`，
// weacon-agent 启动上报时带回该 key，report handler 用 resolveOwnerForReport 校验并
// 把这台机绑定到 key 所属用户。key 单次使用：首次成功绑定即消费；同一台机（同
// agent_id）后续重启/心跳带同一个已消费 key 再上报走幂等放行，其它复用一律拒绝。

/** key 有效期：10 分钟。 */
export const DEVBOX_KEY_TTL_SECONDS = 600;

export interface CreatedDevboxKey {
  key: string;
  expiresAt: Date;
  ttlSeconds: number;
  bindingId: string;
}

export function bindingIdForKey(key: string): string {
  const hex = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

export type DeviceType = 'devbox' | 'local';

/** 为某用户签发一个一次性、10 分钟有效期的 DevBox 绑定 key。 */
export async function createDevboxKey(ownerSsoId: string, deviceType: DeviceType = 'devbox'): Promise<CreatedDevboxKey> {
  // URL 安全、无需转义的随机 token（32 chars base64url ≈ 192 bit）。
  const key = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + DEVBOX_KEY_TTL_SECONDS * 1000);
  await execute(
    `INSERT INTO weacon_devbox_keys (key_value, owner_sso_id, expected_device_type, expires_at)
     VALUES (?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ${DEVBOX_KEY_TTL_SECONDS} SECOND))`,
    // 过期判定同样使用 DB 的 CURRENT_TIMESTAMP。让 DB 生成 expires_at，避免 Node Date
    // 经 Sequelize / mysql2 时区序列化后与 RDS session 时区相差 8 小时。
    [key, ownerSsoId, deviceType],
  );
  return { key, expiresAt, ttlSeconds: DEVBOX_KEY_TTL_SECONDS, bindingId: bindingIdForKey(key) };
}

interface DevboxKeyRow {
  key_value: string;
  owner_sso_id: string;
  expected_device_type: DeviceType;
  expires_at: string;
  consumed_at: string | null;
  agent_id: string | null;
  duration_ms?: number | string | null;
}

export interface ResolveOwnerResult {
  ok: boolean;
  ownerSsoId?: string;
  /** 失败原因（未通过鉴权时用于日志/返回）。 */
  reason?: string;
  newlyBound?: boolean;
  bindingId?: string;
  durationMs?: number;
}

/**
 * Return the consumed binding key for an already-bound agent.
 *
 * The platform re-sends this key during `update-agent` so a weacon-cli daemon
 * that was accidentally restarted without its original arguments can repair
 * its in-memory spawn options before restarting weacon-agent. The key remains
 * valid only for the same persistent agent_id (see resolveOwnerForReport).
 */
export async function getBoundAuthForAgent(agentId: string): Promise<string | null> {
  const row = await queryOne<Pick<DevboxKeyRow, 'key_value'>>(
    `SELECT key_value
       FROM weacon_devbox_keys
      WHERE agent_id = ? AND consumed_at IS NOT NULL
      ORDER BY consumed_at DESC, id DESC
      LIMIT 1`,
    [agentId],
  );
  return row?.key_value ?? null;
}

/**
 * 校验一次上报携带的 key，返回它绑定的用户 sso_id。
 *
 * 规则：
 *  - key 不存在 → 拒绝。
 *  - 未消费且未过期 → **原子消费**（标记 consumed + 记录 agent_id），返回 owner。
 *  - 未消费但已过期 → 拒绝。
 *  - 已消费且 agent_id === 本次 agentId → 幂等放行（同一台机重启/心跳再上报），返回 owner。
 *  - 已消费但 agent_id 属于别的机 → 拒绝（key 已被别的机用掉）。
 */
export async function resolveOwnerForReport(
  key: string,
  agentId: string,
  deviceType: DeviceType = 'devbox',
): Promise<ResolveOwnerResult> {
  if (!key) return { ok: false, reason: 'missing auth key' };

  // 原子消费：只有「未消费 且 未过期」才会命中，避免并发下同一 key 绑定两台机。
  const consumed = await execute(
    `UPDATE weacon_devbox_keys
       SET consumed_at = CURRENT_TIMESTAMP, agent_id = ?
     WHERE key_value = ? AND expected_device_type = ? AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP`,
    [agentId, key, deviceType],
  );
  if (consumed.affectedRows === 1) {
    const row = await queryOne<DevboxKeyRow>(
      'SELECT owner_sso_id, TIMESTAMPDIFF(MICROSECOND, created_at, consumed_at) DIV 1000 AS duration_ms FROM weacon_devbox_keys WHERE key_value = ?',
      [key],
    );
    if (row) return { ok: true, ownerSsoId: row.owner_sso_id, newlyBound: true, bindingId: bindingIdForKey(key), durationMs: Number(row.duration_ms) || 0 };
    // 极端并发：刚 UPDATE 又被删；当作拒绝，安全兜底。
    return { ok: false, reason: 'key vanished after consume' };
  }

  // 没消费成功：查回原因（不存在 / 已消费 / 已过期）。
  const row = await queryOne<DevboxKeyRow>(
    'SELECT owner_sso_id, expected_device_type, expires_at, consumed_at, agent_id FROM weacon_devbox_keys WHERE key_value = ?',
    [key],
  );
  // Unknown credentials are intentionally not assigned a correlation id: the
  // public report endpoint must not become an unauthenticated analytics writer.
  if (!row) return { ok: false, reason: 'unknown auth key' };
  if (row.expected_device_type !== deviceType) {
    return { ok: false, ownerSsoId: row.owner_sso_id, bindingId: bindingIdForKey(key), reason: `auth key is for device type ${row.expected_device_type}, not ${deviceType}` };
  }

  // 已消费：仅当是同一台机再次上报时幂等放行。
  if (row.consumed_at) {
    if (row.agent_id && row.agent_id === agentId) {
      return { ok: true, ownerSsoId: row.owner_sso_id, newlyBound: false, bindingId: bindingIdForKey(key) };
    }
    return { ok: false, ownerSsoId: row.owner_sso_id, bindingId: bindingIdForKey(key), reason: 'auth key already used by another machine' };
  }

  // 未消费却没命中 UPDATE → 只可能是过期。
  return { ok: false, ownerSsoId: row.owner_sso_id, bindingId: bindingIdForKey(key), reason: 'auth key expired' };
}

/** WS accepts either device type; the platform-issued key is authoritative. */
export async function resolveOwnerForWsReport(
  key: string,
  agentId: string,
): Promise<ResolveOwnerResult & { deviceType?: DeviceType }> {
  if (!key) return { ok: false, reason: 'missing auth key' };
  const row = await queryOne<Pick<DevboxKeyRow, 'expected_device_type'>>(
    'SELECT expected_device_type FROM weacon_devbox_keys WHERE key_value = ?',
    [key],
  );
  if (!row || !['devbox', 'local'].includes(row.expected_device_type)) {
    return { ok: false, reason: 'unknown auth key' };
  }
  const owner = await resolveOwnerForReport(key, agentId, row.expected_device_type);
  return { ...owner, deviceType: row.expected_device_type };
}

/** Authenticate an already-consumed binding key for machine-to-machine APIs. */
export async function authenticateBoundAgent(key: string, agentId: string, deviceType: DeviceType): Promise<ResolveOwnerResult> {
  if (!key) return { ok: false, reason: 'missing auth key' };
  const row = await queryOne<DevboxKeyRow>(
    `SELECT owner_sso_id, expected_device_type, expires_at, consumed_at, agent_id
       FROM weacon_devbox_keys WHERE key_value = ? AND consumed_at IS NOT NULL LIMIT 1`,
    [key],
  );
  if (!row || row.agent_id !== agentId) return { ok: false, reason: 'invalid agent credential' };
  if (row.expected_device_type !== deviceType) return { ok: false, reason: 'agent credential has wrong device type' };
  return { ok: true, ownerSsoId: row.owner_sso_id };
}
