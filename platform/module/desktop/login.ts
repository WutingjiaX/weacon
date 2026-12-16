import 'server-only';
import type { SessionIdentity } from '@/module/auth';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction } from '@/module/rds';
import { ensureDesktopLoginSchema } from '@/module/rds/schema';
import { hashLoginToken, loginToken, matchesLoginToken, pkceChallenge } from './login-policy.mjs';

const FLOW_SECONDS = 600;
const CODE_SECONDS = 90;

export async function beginDesktopLogin(environment: string, state: string, challenge: string) {
  await ensureDesktopLoginSchema();
  await executeWeacon('DELETE FROM weacon_desktop_logins WHERE expires_at <= UTC_TIMESTAMP(3) LIMIT 100');
  const browser = loginToken();
  const created = await executeWeacon(
    `INSERT IGNORE INTO weacon_desktop_logins (state_hash, environment, challenge, browser_hash, expires_at)
     VALUES (?, ?, ?, ?, TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)))`,
    [hashLoginToken(state), environment, challenge, hashLoginToken(browser), FLOW_SECONDS],
  );
  if (created.affectedRows !== 1) throw new Error('Desktop login request already exists');
  return { browser, maxAge: FLOW_SECONDS };
}

export async function activeDesktopBrowser(environment: string, state: string, browser: string) {
  await ensureDesktopLoginSchema();
  return Boolean(await queryOneWeaconRow(
    `SELECT state_hash FROM weacon_desktop_logins WHERE state_hash = ? AND environment = ? AND browser_hash = ?
      AND expires_at > UTC_TIMESTAMP(3) AND code_hash IS NULL`,
    [hashLoginToken(state), environment, hashLoginToken(browser)],
  ));
}

export async function issueDesktopCode(environment: string, state: string, browser: string, identity: SessionIdentity) {
  await ensureDesktopLoginSchema();
  const code = loginToken();
  const result = await executeWeacon(
    `UPDATE weacon_desktop_logins
        SET code_hash = ?, identity_json = ?, code_expires_at = TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3))
      WHERE state_hash = ? AND environment = ? AND browser_hash = ?
        AND expires_at > UTC_TIMESTAMP(3) AND code_hash IS NULL`,
    [hashLoginToken(code), JSON.stringify(identity), CODE_SECONDS, hashLoginToken(state), environment, hashLoginToken(browser)],
  );
  return result.affectedRows === 1 ? code : null;
}

export async function redeemDesktopCode(environment: string, state: string, code: string, verifier: string) {
  await ensureDesktopLoginSchema();
  const stateHash = hashLoginToken(state);
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<{ challenge: string; code_hash: string; identity_json: string }>(
      `SELECT challenge, code_hash, identity_json FROM weacon_desktop_logins
        WHERE state_hash = ? AND environment = ?
          AND expires_at > UTC_TIMESTAMP(3) AND code_expires_at > UTC_TIMESTAMP(3)
        FOR UPDATE`,
      [stateHash, environment],
    );
    if (!row || !matchesLoginToken(row.code_hash, hashLoginToken(code))
      || !matchesLoginToken(row.challenge, pkceChallenge(verifier))) return null;
    await tx.execute(
      `UPDATE weacon_desktop_logins SET identity_json = NULL, code_expires_at = NULL WHERE state_hash = ?`,
      [stateHash],
    );
    return JSON.parse(row.identity_json) as SessionIdentity;
  });
}
