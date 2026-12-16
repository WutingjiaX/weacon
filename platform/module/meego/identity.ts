import 'server-only';

import { executeWeacon, queryOneWeaconRow } from '../rds';
import { meegoRequest } from './client';
import { MeegoError } from './errors';
import type { MeegoUser } from './types';

interface MappingRow { meego_user_key: string; email: string; meego_status: string }

function candidates(value: unknown, rows: Record<string, unknown>[] = []): Record<string, unknown>[] {
	if (Array.isArray(value)) for (const item of value) candidates(item, rows);
	else if (value && typeof value === 'object') {
		const row = value as Record<string, unknown>;
		if ('user_key' in row && 'email' in row) rows.push(row);
		for (const child of Object.values(row)) candidates(child, rows);
	}
	return rows;
}

export async function resolveMeegoUser(identity: { ssoId: string; email: string }): Promise<MeegoUser> {
	const email = identity.email.trim().toLowerCase();
	if (!email) throw new MeegoError('当前账号缺少企业邮箱', 422, 'MEEGO_EMAIL_REQUIRED');
	const cached = await queryOneWeaconRow<MappingRow>(
		`SELECT meego_user_key, email, meego_status FROM weacon_meego_user_mappings
		  WHERE sso_id = ? AND email = ? AND expires_at > CURRENT_TIMESTAMP(3)`, [identity.ssoId, email],
	);
	if (cached) return { userKey: cached.meego_user_key, email: cached.email, status: cached.meego_status };
	const payload = await meegoRequest('/open_api/user/search', { query: email });
	const matches = candidates(payload).filter((row) => String(row.email).trim().toLowerCase() === email);
	if (matches.length === 0) throw new MeegoError('Meego 中未找到当前用户', 404, 'MEEGO_USER_NOT_FOUND');
	if (matches.length > 1) throw new MeegoError('Meego 用户匹配不唯一', 409, 'MEEGO_USER_AMBIGUOUS');
	const userKey = String(matches[0].user_key ?? '');
	const status = String(matches[0].status ?? 'activated');
	if (!userKey) throw new MeegoError('Meego 用户信息无效');
	if (status === 'frozen' || status === 'resigned') throw new MeegoError('当前 Meego 用户不可用', 403, 'MEEGO_USER_INACTIVE');
	await executeWeacon(
		`INSERT INTO weacon_meego_user_mappings
		 (sso_id, email, meego_user_key, meego_status, resolved_at, expires_at)
		 VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3) + INTERVAL 1 DAY)
		 ON DUPLICATE KEY UPDATE email = VALUES(email), meego_user_key = VALUES(meego_user_key),
		 meego_status = VALUES(meego_status), resolved_at = VALUES(resolved_at), expires_at = VALUES(expires_at)`,
		[identity.ssoId, email, userKey, status],
	);
	return { userKey, email, status };
}
