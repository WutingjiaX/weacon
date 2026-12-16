import 'server-only';
import type { JwtPayload } from 'jsonwebtoken';
import { executeWeacon as execute, queryOneWeaconRow as queryOne } from '../rds';

export interface UserRow {
  id: number;
  sso_id: string;
  name: string | null;
  email: string | null;
  username: string | null;
  avatar: string | null;
  created_at: string;
  updated_at: string;
}

/** 从 claims 取字符串，兼容数值类型。 */
function claimStr(claims: JwtPayload, key: string): string {
  const v = claims[key];
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

function shouldUpdateDisplayName(current: string, next: string, username: string): boolean {
  current = current.trim();
  next = next.trim();
  username = username.trim();
  if (!next) return false;
  if (!current) return true;
  if (next === username && current !== username) return false;
  return current !== next;
}

export interface UpsertResult {
  ssoId: string;
  user: UserRow;
}

export async function upsertUserFromClaims(claims: JwtPayload): Promise<UpsertResult> {
  const email = claimStr(claims, 'email');
  let username = claimStr(claims, 'username');
  if (!username && email) username = email.split('@')[0];

  const ssoId = email || username;
  if (!ssoId) throw new Error('missing user identity');

  let displayName = claimStr(claims, 'display_name');
  if (!displayName) displayName = username;
  const avatar = claimStr(claims, 'avatar_url');

  const existing = await queryOne<UserRow>('SELECT * FROM weacon_users WHERE sso_id = ?', [ssoId]);
  const nextName = shouldUpdateDisplayName(existing?.name ?? '', displayName, username)
    ? displayName
    : (existing?.name ?? displayName);

  await execute(
    `INSERT INTO weacon_users (sso_id, name, email, username, avatar)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       name = VALUES(name),
       email = VALUES(email),
       username = VALUES(username),
       avatar = VALUES(avatar)`,
    [ssoId, nextName || null, email || null, username || null, avatar || null],
  );

  const user = await queryOne<UserRow>('SELECT * FROM weacon_users WHERE sso_id = ?', [ssoId]);
  if (!user) throw new Error('failed to load user after upsert');
  return { ssoId, user };
}

/** 按 sso_id 查用户资料。 */
export async function getUserBySsoId(ssoId: string): Promise<UserRow | null> {
  return queryOne<UserRow>('SELECT * FROM weacon_users WHERE sso_id = ?', [ssoId]);
}
