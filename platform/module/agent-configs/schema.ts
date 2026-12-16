import 'server-only';
import { queryOneWeaconRow } from '../rds';
import { UserAgentConfigError } from '../user-agent-configs/registry';

const CHECKSUM = 'c15aeda3cd6666cbd997228bd35227e33aaa3560dda67b5b49caef83e617d41c';
let ready = false;
export async function teamAgentConfigSchemaAvailable(): Promise<boolean> {
  if (ready) return true;
  const row = await queryOneWeaconRow<{ checksum: string }>(
    'SELECT checksum FROM weacon_schema_migrations WHERE version = ?', ['071'],
  );
  if (!row) return false;
  if (row.checksum !== CHECKSUM) throw new Error('团队 Agent schema migration 071 checksum mismatch');
  ready = true;
  return true;
}
export async function ensureTeamAgentConfigSchema(): Promise<void> {
  if (!await teamAgentConfigSchemaAvailable()) {
    throw new UserAgentConfigError('团队 Agent 管理需要 schema migration 071', 503, 'SCHEMA_REQUIRED');
  }
}
