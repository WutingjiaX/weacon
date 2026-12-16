import 'server-only';
import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { executeWeacon, queryOneWeaconRow } from '../rds';
import { ensureWeaconSchema } from '../rds/schema';
import { TeamError } from '../teams/errors';
import { TEAM_CONFIG_MODULES, type TeamConfigImportModule, type TeamConfigShare } from './types';

const SHARE_SECRET_KEY = 'team-config-share-signing-key-v1';
let secretPromise: Promise<string> | undefined;

// Persist independently of login secrets so restarts and replicas share one key.
async function loadShareSecret(): Promise<string> {
  await ensureWeaconSchema();
  const read = () => queryOneWeaconRow<{ setting_value: string }>(
    'SELECT setting_value FROM weacon_platform_settings WHERE setting_key = ?', [SHARE_SECRET_KEY],
  );
  let row = await read();
  if (!row) {
    // Concurrent initializers must keep the first key and read back the winner.
    await executeWeacon(
      `INSERT INTO weacon_platform_settings (setting_key, setting_value) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_key = VALUES(setting_key)`,
      [SHARE_SECRET_KEY, randomBytes(32).toString('hex')],
    );
    row = await read();
  }
  if (!row || !/^[a-f0-9]{64}$/.test(row.setting_value)) {
    throw new Error('团队配置分享密钥读取失败');
  }
  return row.setting_value;
}

function shareSecret(): Promise<string> {
  secretPromise ??= loadShareSecret().catch((error: unknown) => {
    secretPromise = undefined;
    throw error;
  });
  return secretPromise;
}
export function parseModules(value: unknown): TeamConfigImportModule[] {
  if (!Array.isArray(value) || !value.length || value.some((item) => !TEAM_CONFIG_MODULES.includes(item))) {
    throw new TeamError('请选择有效的配置类别', 400, 'INVALID_CONFIG_MODULES');
  }
  return [...new Set(value)] as TeamConfigImportModule[];
}
export async function signConfigShare(share: TeamConfigShare, actor: string[]) {
  return jwt.sign({ ...share, actor }, await shareSecret(), { algorithm: 'HS256', audience: 'team-config-share' });
}
export async function verifyConfigShare(token: string): Promise<TeamConfigShare & { actor: string[] }> {
  const secret = await shareSecret();
  try {
    const value = jwt.verify(token, secret, { algorithms: ['HS256'], audience: 'team-config-share' });
    if (typeof value === 'string' || !Number.isSafeInteger(value.sourceTeam?.id)
      || typeof value.sourceTeam?.name !== 'string' || !Array.isArray(value.actor)
      || !value.actor.length || value.actor.some((id: unknown) => typeof id !== 'string')) throw new Error();
    return { sourceTeam: value.sourceTeam, modules: parseModules(value.modules), actor: value.actor };
  } catch {
    throw new TeamError('配置分享链接无效，请重新导出', 400, 'INVALID_CONFIG_SHARE');
  }
}
