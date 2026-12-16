import 'server-only';
import type { SessionIdentity } from '../auth';
import { queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { getEditableBotRow, lockEditableBot, parseExpectedConfigVersion } from '../user-bots/config-access';
import { UserAgentConfigError } from '../user-agent-configs/registry';
import { readConfig } from './store';
import { ensureUnifiedAgentStorage } from './storage';
import { recordConfigChange } from './mutations';
import type { AgentConfig, AgentConfigInput } from './types';
import { assertConfigVersion, positiveConfigId } from './version';

export async function agentConfigUsage(actor: SessionIdentity, config: AgentConfig) {
  await ensureUnifiedAgentStorage();
  const team = config.scope === 'team';
  const bots = await queryWeaconRows<{ id: number; scope: string; team_id: number | null; config_version: number }>(
    `SELECT id, scope, team_id, config_version FROM weacon_user_bots
     WHERE agent_config_id = ? AND ${team ? "(team_id = ? OR (scope = 'user' AND owner_sso_id = ?))" : 'owner_sso_id = ?'} ORDER BY id`,
    team ? [config.globalId, config.teamId, actor.ssoId] : [config.globalId, actor.ssoId],
  );
  const total = await queryOneWeaconRow<{ count: number; blocking_count?: number }>(
    `SELECT COUNT(*) AS count${team ? ", COUNT(CASE WHEN scope <> 'user' THEN 1 END) AS blocking_count" : ''}
       FROM weacon_user_bots WHERE agent_config_id = ?${!team && config.readonly ? ' AND owner_sso_id = ?' : ''}`,
    !team && config.readonly ? [config.globalId, actor.ssoId] : [config.globalId],
  );
  const blockingCount = team ? total?.blocking_count : total?.count;
  return { bots: bots.map((row) => ({ id: Number(row.id), scope: row.scope, teamId: row.team_id, configVersion: Number(row.config_version) })),
    botCount: Number(total?.count ?? 0), canDelete: Number(blockingCount ?? 0) === 0 && (!team || config.capabilities?.canDelete === true) };
}

export async function bindAgentConfig(actor: SessionIdentity, config: AgentConfig, input: AgentConfigInput, sourceChatId?: string): Promise<Record<string, unknown>> {
  const botId = positiveConfigId(input.botId, 'botId');
  const expected = parseExpectedConfigVersion(input.expectedConfigVersion);
  if (expected === undefined) throw new UserAgentConfigError('缺少 Bot 基线版本 expectedConfigVersion');
  const mismatch = () => new UserAgentConfigError('Bot 与 Agent 必须属于同一个人或同一团队', 400, 'BINDING_SCOPE_MISMATCH');
  const personalBot = config.scope === 'personal' ? await getEditableBotRow(actor, botId) : null;
  if (personalBot && personalBot.scope !== 'user') throw mismatch();
  await withWeaconTransaction(async (tx) => {
    const currentConfig = await readConfig(actor, { type: config.scope, teamId: config.teamId }, config.id, tx);
    if (config.scope === 'team' && !currentConfig.capabilities?.canBind) throw new UserAgentConfigError('团队观察者不能更改 Agent 绑定', 403, 'TEAM_AGENT_READ_ONLY');
    assertConfigVersion(currentConfig, input);
    if (input.operation === 'bind' && currentConfig.agentsMd.length > 16_000) throw new UserAgentConfigError('Bot 的 AGENTS.md 不能超过 16000 个字符');
    // readConfig locks membership and the Agent. Only the same team's binding is writable here.
    const locked = personalBot ? await lockEditableBot(tx, actor, personalBot, expected)
      : await tx.queryOne<{ agent_config_id: number | null; config_version: number }>(
        "SELECT agent_config_id, config_version FROM weacon_user_bots WHERE id = ? AND scope = 'team' AND team_id = ? FOR UPDATE",
        [botId, currentConfig.teamId],
      );
    if (!locked) throw mismatch();
    if (Number(locked.config_version) !== expected) throw new UserAgentConfigError('机器人配置已更改，请刷新后重试', 409, 'BINDING_CHANGED');
    if (input.operation === 'unbind') {
      const current = locked.agent_config_id;
      if (Number(current) !== currentConfig.globalId) throw new UserAgentConfigError('Bot 当前绑定不匹配，请重新读取', 409, 'BINDING_CHANGED');
    }
    const remove = input.operation === 'unbind';
    await tx.execute(
      `UPDATE weacon_user_bots SET agent_config_id = ?, worktree_agent_config_id = ?, worktree_team_agent_config_id = ?,
       ${personalBot ? "system_prompt = '', " : ''}config_version = config_version + 1 WHERE id = ?`,
      [remove ? null : currentConfig.globalId, !remove && personalBot ? config.id : null, !remove && !personalBot ? config.id : null, botId],
    );
    await recordConfigChange(tx, actor, input.operation, config, config, sourceChatId);
  });
  return { botId, configVersion: expected + 1, effective: 'new-chat' };
}
