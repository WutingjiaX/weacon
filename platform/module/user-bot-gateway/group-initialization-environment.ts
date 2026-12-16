import 'server-only';

import { queryWeaconRows, queryOneWeaconRow, type WeaconTransaction } from '../rds';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import type { GroupInitialization } from './group-initialization-store';

export function groupInitializationConfig(config: UserBotRuntimeConfig, row: Pick<GroupInitialization,
  'selected_agent_id' | 'selected_provider'>): UserBotRuntimeConfig {
  return { ...config, worktreeAgentId: row.selected_agent_id ?? config.worktreeAgentId,
    worktreeProvider: row.selected_provider ?? config.worktreeProvider };
}

export function missingGroupEnvironment(config: UserBotRuntimeConfig): boolean {
  return (config.scope === 'user' && !config.worktreeAgentId) || !config.worktreeProvider;
}

export async function listGroupDevboxOptions(config: UserBotRuntimeConfig): Promise<Array<{ id: string; label: string }>> {
  // Team Bots retain their ordered shared pool; this selector is for User Bots.
  if (config.scope !== 'user') return [];
  const rows = await queryWeaconRows<{ agent_id: string; name: string | null; hostname: string | null }>(
    `SELECT agent_id, name, hostname FROM weacon_agents WHERE owner_sso_id = ? ORDER BY name, hostname, agent_id`,
    [config.ownerSsoId],
  );
  return rows.map((row) => ({ id: row.agent_id, label: row.name || row.hostname || row.agent_id }));
}

export async function assertGroupDevboxAccess(config: UserBotRuntimeConfig, transaction?: WeaconTransaction): Promise<void> {
  if (config.scope !== 'user') return;
  const queryOne = transaction ? transaction.queryOne.bind(transaction) : queryOneWeaconRow;
  const agent = config.worktreeAgentId && await queryOne<{ agent_id: string }>(
    `SELECT agent_id FROM weacon_agents WHERE agent_id = ? AND owner_sso_id = ?${transaction ? ' FOR UPDATE' : ''}`,
    [config.worktreeAgentId, config.ownerSsoId],
  );
  if (!agent) throw new Error('所选 DevBox 不存在或已不可访问，请刷新后重新选择');
}
