import 'server-only';

import { createHash } from 'node:crypto';
import { executeWeacon, queryOneWeaconRow } from '../rds';
import { larkUserEmailCacheSchemaAvailable } from '../rds/schema';
import { getLarkConfig } from './config';
import { resolveEmailByUserId } from './users';

const inFlight = new Map<string, Promise<string>>();

async function lookupEmail(directoryKey: string, userId: string): Promise<string> {
  let cacheAvailable = false;
  try {
    cacheAvailable = await larkUserEmailCacheSchemaAvailable();
    if (cacheAvailable) {
      const cached = await queryOneWeaconRow<{ email: string }>(
        `SELECT email FROM weacon_lark_user_email_cache
          WHERE directory_key = ? AND user_id = ?`,
        [directoryKey, userId],
      );
      if (cached?.email) return cached.email;
    }
  } catch {
    console.warn('[weacon-lark] user email cache lookup failed');
  }

  // Record when verification began so a late response cannot replace a newer lookup.
  const verifiedAt = new Date();
  const email = await resolveEmailByUserId(userId);
  if (cacheAvailable) {
    await executeWeacon(
      `INSERT INTO weacon_lark_user_email_cache (directory_key, user_id, email, verified_at)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         email = IF(verified_at <= VALUES(verified_at), VALUES(email), email),
         verified_at = GREATEST(verified_at, VALUES(verified_at))`,
      [directoryKey, userId, email, verifiedAt],
    ).catch(() => console.warn('[weacon-lark] user email cache write failed'));
  }
  return email;
}

/** Resolve a tenant user_id in the configured Platform Bot directory. */
export async function resolveCachedEmailByUserId(userId: string): Promise<string> {
  const normalized = userId.trim();
  if (!normalized) throw new Error('Cannot resolve Lark user without a tenant user_id');
  const { appId, apiBase } = getLarkConfig();
  const directoryKey = createHash('sha256').update(JSON.stringify([apiBase, appId])).digest('hex');
  const key = `${directoryKey}:${normalized}`;
  let request = inFlight.get(key);
  if (!request) {
    request = lookupEmail(directoryKey, normalized).finally(() => inFlight.delete(key));
    inFlight.set(key, request);
  }
  return request;
}
