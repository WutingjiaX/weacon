import 'server-only';
import {
  executeWeacon as execute,
  queryOneWeaconRow as queryOne,
  type WeaconTransaction,
} from '../rds';
import { ensureAgentRuntimeSchema, ensureClaudeAutoContinueSchema } from '../rds/schema';

// Weacon Platform — 用户维度个人配置数据访问层
// ===========================================================================
// weacon_user_settings：按 sso_id 归属的个人配置。首个字段 subagent_enabled
// 控制「Subagent MCP 后台派发」能力是否对该用户开启（决定 send/turn 时是否给
// main claude 挂 --mcp-config）。缺行视为默认关闭。
// ===========================================================================

export interface UserSettings {
  subagentEnabled: boolean;
  claudeAutoContinueEnabled: boolean;
  selectedTeamId: number | null;
}

interface UserSettingsRow {
  subagent_enabled: number | boolean;
  claude_auto_continue_enabled: number | boolean;
  selected_team_id: number | null;
}

/** Whether the user has enabled subagent background dispatch (default false). */
export async function getSubagentEnabled(ssoId: string): Promise<boolean> {
  await ensureAgentRuntimeSchema();
  const row = await queryOne<UserSettingsRow>(
    'SELECT subagent_enabled FROM weacon_user_settings WHERE sso_id = ?',
    [ssoId],
  );
  return Boolean(row?.subagent_enabled);
}

/** Whether Claude Code process-exit failures should append an automatic continuation prompt. */
export async function getClaudeAutoContinueEnabled(ssoId: string): Promise<boolean> {
  await ensureClaudeAutoContinueSchema();
  const row = await queryOne<UserSettingsRow>(
    'SELECT claude_auto_continue_enabled FROM weacon_user_settings WHERE sso_id = ?',
    [ssoId],
  );
  return Boolean(row?.claude_auto_continue_enabled);
}

/** Full settings snapshot for the settings page (extend as more fields land). */
export async function getUserSettings(ssoId: string): Promise<UserSettings> {
  await ensureClaudeAutoContinueSchema();
  const row = await queryOne<UserSettingsRow>(
    'SELECT subagent_enabled, claude_auto_continue_enabled, selected_team_id FROM weacon_user_settings WHERE sso_id = ?',
    [ssoId],
  );
  return {
    subagentEnabled: Boolean(row?.subagent_enabled),
    claudeAutoContinueEnabled: Boolean(row?.claude_auto_continue_enabled),
    selectedTeamId: row?.selected_team_id ?? null,
  };
}

/** Read the persisted team-space selection; null represents personal space or no selection. */
export async function getSelectedTeamId(ssoId: string, transaction?: WeaconTransaction): Promise<number | null> {
  const read = transaction ? transaction.queryOne.bind(transaction) : queryOne;
  const row = await read<{ selected_team_id: number | null }>(
    'SELECT selected_team_id FROM weacon_user_settings WHERE sso_id = ?', [ssoId],
  );
  return row?.selected_team_id ?? null;
}

/** Read only the DevBox preference without widening the general user-settings API. */
export async function getDefaultDevboxAgentId(ssoId: string): Promise<string | null> {
  await ensureAgentRuntimeSchema();
  const row = await queryOne<{ default_devbox_agent_id: string | null }>(
    'SELECT default_devbox_agent_id FROM weacon_user_settings WHERE sso_id = ?',
    [ssoId],
  );
  return row?.default_devbox_agent_id ?? null;
}

/** Persist the user's default DevBox. Clearing uses the compare-and-clear helper below. */
export async function setDefaultDevboxAgentId(ssoId: string, agentId: string): Promise<void> {
  await execute(
    `INSERT INTO weacon_user_settings (sso_id, default_devbox_agent_id)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE default_devbox_agent_id = VALUES(default_devbox_agent_id)`,
    [ssoId, agentId],
  );
}

/** Clear this DevBox only if it is still the user's current default (safe across stale tabs). */
export async function clearDefaultDevboxAgentId(ssoId: string, agentId: string): Promise<void> {
  await execute(
    'UPDATE weacon_user_settings SET default_devbox_agent_id = NULL WHERE sso_id = ? AND default_devbox_agent_id = ?',
    [ssoId, agentId],
  );
}

/** Upsert the user's subagent-enabled flag. */
export async function setSubagentEnabled(ssoId: string, enabled: boolean): Promise<void> {
  await execute(
    `INSERT INTO weacon_user_settings (sso_id, subagent_enabled)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE subagent_enabled = VALUES(subagent_enabled)`,
    [ssoId, enabled ? 1 : 0],
  );
}

/** Upsert the user's Claude Code automatic-continuation flag. */
export async function setClaudeAutoContinueEnabled(ssoId: string, enabled: boolean): Promise<void> {
  await ensureClaudeAutoContinueSchema();
  await execute(
    `INSERT INTO weacon_user_settings (sso_id, claude_auto_continue_enabled)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE claude_auto_continue_enabled = VALUES(claude_auto_continue_enabled)`,
    [ssoId, enabled ? 1 : 0],
  );
}

/** Persist the user's team-space selection. Null represents the personal space. */
export async function setSelectedTeamId(ssoId: string, teamId: number | null): Promise<void> {
  await execute(
    `INSERT INTO weacon_user_settings (sso_id, selected_team_id)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE selected_team_id = VALUES(selected_team_id)`,
    [ssoId, teamId],
  );
}
