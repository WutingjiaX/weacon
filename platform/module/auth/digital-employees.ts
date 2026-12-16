import 'server-only';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { digitalEmployeesSchemaAvailable, digitalEmployeePrincipalsSchemaAvailable, ensureDigitalEmployeesSchema } from '../rds/schema';
import { resolveLarkUserByEmail } from '../lark/users';

export interface DigitalEmployee {
  id: string;
  email: string;
  createdAt: string;
}
export interface DigitalEmployeeGrant {
  version?: 2;
  botOwnerSsoId?: string;
  id: string;
  ownerSsoId: string;
  email: string;
  userId: string;
}

export class DigitalEmployeeInputError extends Error {}
export class DigitalEmployeeAuthorizationError extends Error {
  readonly code = 'DIGITAL_EMPLOYEE_AUTHORIZATION';
}

export function normalizeDigitalEmployeeEmail(value: unknown): string {
  if (typeof value !== 'string') throw new DigitalEmployeeInputError('请输入企业邮箱');
  const email = value.trim().toLowerCase();
  if (email.length > 255 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
    throw new DigitalEmployeeInputError('请输入有效的企业邮箱');
  }
  return email;
}

export async function listDigitalEmployees(ownerSsoId: string): Promise<DigitalEmployee[]> {
  await ensureDigitalEmployeesSchema();
  return queryWeaconRows<DigitalEmployee>(
    `SELECT CAST(id AS CHAR) AS id, email, created_at AS createdAt FROM weacon_user_digital_employees
      WHERE owner_sso_id = ? AND revoked_at IS NULL ORDER BY id`, [ownerSsoId]);
}

export async function addDigitalEmployee(ownerSsoId: string, value: unknown): Promise<void> {
  await ensureDigitalEmployeesSchema();
  const email = normalizeDigitalEmployeeEmail(value);
  const user = await resolveLarkUserByEmail(email);
  if (!user) throw new DigitalEmployeeInputError('未找到该企业邮箱对应的飞书用户，请检查邮箱或平台 Bot 的通讯录可见范围');
  const principalsAvailable = await digitalEmployeePrincipalsSchemaAvailable();
  // Lock the owner, not just existing grants: concurrent first additions must also serialize.
  await withWeaconTransaction(async (tx) => {
    // This identity row also serializes two different owners' first additions.
    if (principalsAvailable) {
      await tx.execute(`INSERT INTO weacon_digital_employee_principals (feishu_user_id) VALUES (?)
        ON DUPLICATE KEY UPDATE feishu_user_id = VALUES(feishu_user_id)`, [user.userId]);
    }
    const owner = await tx.queryOne<{ sso_id: string }>('SELECT sso_id FROM weacon_users WHERE sso_id = ? FOR UPDATE', [ownerSsoId]);
    if (!owner) throw new DigitalEmployeeInputError('当前用户已不可用');
    if (principalsAvailable) {
      // The identity row serializes this user's grants. A locking range read here
      // would gap-lock other employees under RR; take the first snapshot after both locks.
      const grants = await tx.query<{ id: string; owner_sso_id: string; existing_owner_sso_id: string | null }>(
        `SELECT CAST(employee.id AS CHAR) AS id, employee.owner_sso_id, owner.sso_id AS existing_owner_sso_id
           FROM weacon_user_digital_employees employee LEFT JOIN weacon_users owner ON owner.sso_id = employee.owner_sso_id
          WHERE employee.feishu_user_id = ? AND employee.revoked_at IS NULL`, [user.userId]);
      const conflict = grants.find((grant) => grant.existing_owner_sso_id !== null);
      if (conflict) throw new DigitalEmployeeInputError(conflict.owner_sso_id === ownerSsoId ? '该数字员工已添加' : '该数字员工已由其他用户授权，请先撤销原授权');
      // Repair grants left by older account-deletion code; never revive their IDs.
      for (const grant of grants) await tx.execute(
        'UPDATE weacon_user_digital_employees SET revoked_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND owner_sso_id = ? AND revoked_at IS NULL',
        [grant.id, grant.owner_sso_id]);
    }
    const existing = await tx.queryOne<{ id: string }>(
      `SELECT id FROM weacon_user_digital_employees WHERE owner_sso_id = ? AND revoked_at IS NULL
        AND (email = ? OR feishu_user_id = ?) LIMIT 1`, [ownerSsoId, email, user.userId]);
    if (existing) throw new DigitalEmployeeInputError('该数字员工已添加');
    await tx.execute('INSERT INTO weacon_user_digital_employees (owner_sso_id, email, feishu_user_id) VALUES (?, ?, ?)',
      [ownerSsoId, email, user.userId]);
  });
}

export async function revokeDigitalEmployee(ownerSsoId: string, id: string): Promise<void> {
  await ensureDigitalEmployeesSchema();
  if (!/^[1-9]\d*$/.test(id)) throw new DigitalEmployeeInputError('数字员工编号无效');
  await withWeaconTransaction(async (tx) => {
    await tx.queryOne('SELECT sso_id FROM weacon_users WHERE sso_id = ? FOR UPDATE', [ownerSsoId]);
    await tx.execute('UPDATE weacon_user_digital_employees SET revoked_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND owner_sso_id = ? AND revoked_at IS NULL', [id, ownerSsoId]);
  });
}

/** Only Platform-resolved account email and tenant user_id may enter here. No success cache. */
export async function findDigitalEmployee(ownerSsoId: string, userId: string, email: string): Promise<DigitalEmployeeGrant | null> {
  if (!userId || !email || !await digitalEmployeesSchemaAvailable()) return null;
  return queryOneWeaconRow<DigitalEmployeeGrant>(
    `SELECT CAST(id AS CHAR) AS id, owner_sso_id AS ownerSsoId, email, feishu_user_id AS userId
       FROM weacon_user_digital_employees
      WHERE owner_sso_id = ? AND feishu_user_id = ? AND email = ? AND revoked_at IS NULL LIMIT 1`,
    [ownerSsoId, userId, email]);
}

export function parseDigitalEmployeeGrant(value: unknown): DigitalEmployeeGrant | null {
  if (value == null) return null;
  const grant: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  if (!grant || typeof grant !== 'object') throw new Error('数字员工授权记录无效');
  const data = grant as Record<string, unknown>;
  if (!['id', 'ownerSsoId', 'email', 'userId'].every((key) => typeof data[key] === 'string' && data[key])) throw new Error('数字员工授权记录无效');
  if (data.version !== undefined && (data.version !== 2 || typeof data.botOwnerSsoId !== 'string' || !data.botOwnerSsoId)) throw new Error('数字员工授权版本或目标 Bot 身份无效');
  return data as unknown as DigitalEmployeeGrant;
}

export async function validateDigitalEmployeeGrant(ownerSsoId: string, grant: DigitalEmployeeGrant): Promise<void> {
  const current = grant.version === 2
    ? await findDigitalEmployeePrincipal(grant.userId, grant.email)
    : await findDigitalEmployee(ownerSsoId, grant.userId, grant.email);
  if (grant.ownerSsoId !== ownerSsoId || current?.id !== grant.id || current.ownerSsoId !== grant.ownerSsoId) throw new DigitalEmployeeAuthorizationError('数字员工授权已撤销或 Bot 所有者已变更');
}

/** Ambiguous historical grants must never choose a principal by row order. */
export async function findDigitalEmployeePrincipal(userId: string, email: string): Promise<DigitalEmployeeGrant | null> {
  if (!await digitalEmployeePrincipalsSchemaAvailable()) throw new DigitalEmployeeAuthorizationError('跨 Bot 数字员工授权需要 migration 067');
  const rows = await queryWeaconRows<DigitalEmployeeGrant>(
    `SELECT CAST(id AS CHAR) AS id, owner_sso_id AS ownerSsoId, email, feishu_user_id AS userId
       FROM weacon_user_digital_employees WHERE feishu_user_id = ? AND revoked_at IS NULL LIMIT 2`, [userId]);
  if (rows.length > 1) throw new DigitalEmployeeAuthorizationError('该数字员工存在多个有效授权人，请先撤销重复授权');
  const grant = rows[0];
  if (!grant || grant.email !== email) return null;
  const owner = await queryOneWeaconRow('SELECT sso_id FROM weacon_users WHERE sso_id = ?', [grant.ownerSsoId]);
  if (!owner) throw new DigitalEmployeeAuthorizationError('数字员工授权人已不可用');
  return grant;
}
