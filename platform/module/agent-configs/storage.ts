import 'server-only';
import { type WeaconTransaction, queryOneWeaconRow } from '../rds';
import { UserAgentConfigError } from './files';

export const UNIFIED_AGENT_STORAGE_KEY = 'agent-config-storage-v1';
export const UNIFIED_AGENT_SCHEMA_CHECKSUM = '80c57d514c8f06faad68eaabec7d2dc3d1a4f70076d4b2f1ecfe6d0a78401209';

/** Deliberately uncached: activation/maintenance applies to every process and worker. */
export async function ensureUnifiedAgentStorage(tx?: WeaconTransaction): Promise<void> {
  // A transaction already owns a connection; never acquire another from its pool.
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const migration = await query<{ checksum: string }>(
    'SELECT checksum FROM weacon_schema_migrations WHERE version = ?', ['074'],
  );
  if (!migration || migration.checksum !== UNIFIED_AGENT_SCHEMA_CHECKSUM) {
    throw new UserAgentConfigError('Agent 统一存储需要 schema migration 074', 503, 'SCHEMA_REQUIRED');
  }
  const state = await query<{ setting_value: string }>(
    'SELECT setting_value FROM weacon_platform_settings WHERE setting_key = ?', [UNIFIED_AGENT_STORAGE_KEY],
  );
  if (state?.setting_value !== 'unified') {
    throw new UserAgentConfigError('Agent 配置正在等待停写迁移，暂不可读写；请完成统一存储激活', 503, 'AGENT_STORAGE_NOT_READY');
  }
}
