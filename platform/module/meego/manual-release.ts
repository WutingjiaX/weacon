import 'server-only';
import { readFile } from 'node:fs/promises';
import type { WeaconTransaction } from '../rds';
import { MeegoError } from './errors';

/** Pre-085 Webhook readers use every link to pick a Feishu group. */
export async function requireManualMeegoWriter(tx: WeaconTransaction, env: NodeJS.ProcessEnv = process.env) {
  const release = env.WEACON_RELEASE_ID;
  const file = env.WEACON_PLATFORM_RUNTIME_STATE;
  if (!release && !file) return; // Unmanaged local development.
  const unavailable = () => new MeegoError('请先切换至支持手填 Meego 关联的 Platform 版本', 503, 'MANUAL_MEEGO_UNAVAILABLE');
  if (!file || !release) throw unavailable();
  // A rollback blocks new writers in the state file, then takes the exclusive lock
  // on this row to wait for already admitted transactions to commit.
  if (!await tx.queryOne("SELECT version FROM weacon_schema_migrations WHERE version = '085' LOCK IN SHARE MODE")) {
    throw unavailable();
  }
  try {
    const state = JSON.parse(await readFile(file, 'utf8'));
    const serving = [state.live, state.candidate].filter(Boolean);
    if (!state.manualMeegoBlocked && serving.some(entry => entry.id === release)
      && serving.every(entry => entry.meegoLinkSource === 1)) return;
  } catch { /* An unreadable state cannot authorize new manual links. */ }
  throw unavailable();
}
