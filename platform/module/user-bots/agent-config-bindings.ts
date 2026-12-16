import 'server-only';

import type { SessionIdentity } from '../auth';
import { getUserBySsoId, type UserRow } from '../auth/users';
import type { WeaconTransaction } from '../rds';
import { requireTeamAgentAccess } from '../agent-configs/access';
import { UserAgentConfigError } from '../agent-configs/files';
import { getTeamAgentConfig, lockTeamAgentConfig, resolveTeamAgentConfig } from '../agent-configs/team';
import { ensureTeamAgentConfigSchema } from '../agent-configs/schema';
import { lockVisibleUserAgentConfig, resolveVisibleUserAgentConfig } from '../user-agent-configs/registry';
import { ensureUnifiedAgentStorage } from '../agent-configs/storage';
import { readConfig, legacyConfigRow, globalConfigRow, resolvePersonalConfig, resolveTeamConfig } from '../agent-configs/store';
import type { AgentConfig } from '../agent-configs/types';
import { BotConfigError } from './config-errors';
import type { UserBotRow, UserBotRuntimeConfig } from './registry';

export interface BotAgentBinding { userAgentConfigId: number | null; teamAgentConfigId: number | null }

/** Missing new fields from older clients preserve an existing team binding. */
export function botAgentBinding(row: UserBotRow, input: { userAgentConfigId: number | null; teamAgentConfigId?: number | null }): BotAgentBinding {
  const teamAgentConfigId = input.teamAgentConfigId === undefined
    ? (input.userAgentConfigId == null ? row.worktree_team_agent_config_id ?? null : null)
    : input.teamAgentConfigId;
  if (input.userAgentConfigId != null && teamAgentConfigId != null) throw new BotConfigError(400, '个人 Agent 和团队 Agent 不能同时绑定');
  for (const id of [input.userAgentConfigId, teamAgentConfigId]) {
    if (id != null && (!Number.isSafeInteger(id) || id <= 0)) throw new BotConfigError(400, 'Agent 配置参数无效');
  }
  if (teamAgentConfigId != null && row.scope === 'team' && row.team_id == null) throw new BotConfigError(400, '机器人团队归属无效');
  if (row.scope === 'team' && input.userAgentConfigId != null && input.userAgentConfigId !== row.worktree_agent_config_id) {
    throw new BotConfigError(400, '请先将个人 Agent 快照导入团队，再绑定团队 Agent');
  }
  return { userAgentConfigId: input.userAgentConfigId, teamAgentConfigId };
}

async function readPersonalBotTeamAgent(ownerSsoId: string, teamId: number, id: number, tx?: WeaconTransaction) {
  const owner = tx
    ? await tx.queryOne<Pick<UserRow, 'email' | 'username'>>('SELECT email, username FROM weacon_users WHERE sso_id = ?', [ownerSsoId])
    : await getUserBySsoId(ownerSsoId);
  if (!owner) throw new BotConfigError(403, '无法核验机器人 Owner 的团队权限');
  const actor = { ssoId: ownerSsoId, email: owner.email ?? '', username: owner.username ?? '' };
  if (await requireTeamAgentAccess(actor, teamId, false, tx) === 'observer') {
    throw new BotConfigError(403, '团队观察者无法运行团队 Agent');
  }
  return readConfig(actor, { type: 'team', teamId }, id, tx);
}

/** Resolve the Agent's team before taking any write locks. */
export async function validateBotAgentBinding(actor: SessionIdentity, row: UserBotRow, binding: BotAgentBinding): Promise<number | null> {
  let config;
  let teamId: number | null = null;
  if (binding.teamAgentConfigId != null) {
    await ensureTeamAgentConfigSchema();
    if (row.scope === 'team') {
      teamId = Number(row.team_id);
      config = await getTeamAgentConfig(actor, teamId, binding.teamAgentConfigId);
    } else {
      await ensureUnifiedAgentStorage();
      const selected = await legacyConfigRow('team', binding.teamAgentConfigId);
      if (selected?.team_id == null) throw new BotConfigError(404, '所选团队 Agent 配置不存在');
      teamId = Number(selected.team_id);
      config = await readPersonalBotTeamAgent(row.owner_sso_id, teamId, binding.teamAgentConfigId);
    }
  } else if (binding.userAgentConfigId != null) {
    if (binding.userAgentConfigId !== row.worktree_agent_config_id
      && !await resolveVisibleUserAgentConfig(actor.ssoId, binding.userAgentConfigId)) throw new BotConfigError(403, '所选 Agent 配置当前操作者不可访问');
    config = await resolveVisibleUserAgentConfig(row.owner_sso_id, binding.userAgentConfigId);
    if (!config) throw new BotConfigError(400, '机器人 Owner 无法使用所选 Agent 配置，请先分享并由 Owner 导入');
  }
  if (config && config.agentsMd.length > 16_000) throw new BotConfigError(400, 'Agent 的 AGENTS.md 不能超过 16000 个字符');
  return teamId;
}

export async function lockBotAgentBinding(
  transaction: WeaconTransaction, actor: SessionIdentity, row: UserBotRow, binding: BotAgentBinding, teamId: number | null,
): Promise<void> {
  await ensureUnifiedAgentStorage(transaction);
  let agentsMd: string;
  if (binding.teamAgentConfigId != null) {
    if (teamId == null) throw new BotConfigError(404, '所选团队 Agent 配置不存在');
    if (row.scope === 'team') {
      await lockTeamAgentConfig(transaction, actor, teamId, binding.teamAgentConfigId);
      agentsMd = (await readConfig(actor, { type: 'team', teamId }, binding.teamAgentConfigId, transaction)).agentsMd;
    } else {
      agentsMd = (await readPersonalBotTeamAgent(row.owner_sso_id, teamId, binding.teamAgentConfigId, transaction)).agentsMd;
    }
  } else if (binding.userAgentConfigId != null) {
    await lockVisibleUserAgentConfig(transaction, row.owner_sso_id, binding.userAgentConfigId);
    agentsMd = (await readConfig({ ssoId: row.owner_sso_id, email: '', username: '' }, { type: 'personal' }, binding.userAgentConfigId, transaction)).agentsMd;
  } else return;
  if (agentsMd.length > 16_000) throw new BotConfigError(400, 'Agent 的 AGENTS.md 不能超过 16000 个字符');
}

export function hasBotAgentConfig(config: UserBotRuntimeConfig): boolean {
  return config.agentConfigId != null || config.worktreeAgentConfigId != null || config.worktreeTeamAgentConfigId != null;
}

async function resolvePersonalBotTeamAgent(ownerSsoId: string, teamId: number, id: number) {
  try {
    return await readPersonalBotTeamAgent(ownerSsoId, teamId, id);
  } catch (error) {
    if (error instanceof BotConfigError && error.status === 403) return null;
    if (error instanceof UserAgentConfigError && ['TEAM_NOT_FOUND', 'TEAM_ARCHIVED', 'AGENT_NOT_FOUND'].includes(error.code)) return null;
    throw error;
  }
}

/** Team Bots use team ownership. Personal Bots use their Owner's current team access. */
export async function resolveBotAgentConfig(config: UserBotRuntimeConfig): Promise<AgentConfig | null> {
  if (config.agentConfigId !== undefined) {
    if (config.agentConfigId == null) return null;
    const row = await globalConfigRow(config.agentConfigId);
    if (!row) return null;
    if (row.type === 'team') {
      if (row.team_id == null) return null;
      const teamId = Number(row.team_id);
      const id = Number(row.legacy_id);
      return config.scope === 'team'
        ? config.teamId === teamId ? resolveTeamConfig(teamId, id) : null
        : resolvePersonalBotTeamAgent(config.ownerSsoId, teamId, id);
    }
    return resolvePersonalConfig(config.ownerSsoId, Number(row.legacy_id));
  }
  if (config.worktreeTeamAgentConfigId != null) {
    if (config.worktreeAgentConfigId != null) return null;
    const id = config.worktreeTeamAgentConfigId;
    if (config.scope === 'team') return config.teamId == null ? null : resolveTeamAgentConfig(config.teamId, id);
    await ensureUnifiedAgentStorage();
    const row = await legacyConfigRow('team', id);
    return row?.team_id == null ? null : resolvePersonalBotTeamAgent(config.ownerSsoId, Number(row.team_id), id);
  }
  return config.worktreeAgentConfigId == null ? null : resolveVisibleUserAgentConfig(config.ownerSsoId, config.worktreeAgentConfigId);
}

/** Compatibility columns are projections only. Runtime and usage use agent_config_id. */
export async function persistCanonicalBotBinding(tx: WeaconTransaction, botId: number, binding: BotAgentBinding): Promise<void> {
  const type = binding.teamAgentConfigId != null ? 'team' : 'personal';
  const id = binding.teamAgentConfigId ?? binding.userAgentConfigId;
  const row = id == null ? null : await legacyConfigRow(type, id, tx);
  if (id != null && !row) throw new BotConfigError(404, '所选 Agent 配置不存在');
  await tx.execute('UPDATE weacon_user_bots SET agent_config_id = ? WHERE id = ?', [row?.id ?? null, botId]);
}
