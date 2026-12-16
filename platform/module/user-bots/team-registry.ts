import 'server-only';

import { getUserBySsoId } from '../auth/users';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureWeaconSchema } from '../rds/schema';
import { requireTeamBotAccess } from './team-access';
export { requireTeamBotAccess, requireTeamBotDevbox } from './team-access';
import { BotConfigError } from './config-errors';
import { getEditableBotRow, lockEditableBot, type BotActor } from './config-access';
import { validateTeamBotDevboxes, replaceTeamBotDevboxes } from './team-devboxes';
import { encryptBotSecret } from './credentials';
import { fetchLarkAppMetadata, resolveLarkOpenIdByEmail } from './lark-app';
import { enrich, getUserBotRow, type UserBot, type UserBotRow } from './registry';

export async function listTeamBots(teamId: number, actorIds: string[]): Promise<UserBot[]> {
  await ensureWeaconSchema();
  const role = await requireTeamBotAccess(teamId, actorIds, false);
  const rows = await queryWeaconRows<UserBotRow>(
    `SELECT * FROM weacon_user_bots WHERE scope = 'team' AND team_id = ? ORDER BY updated_at DESC, id DESC`, [teamId],
  );
  return Promise.all(rows.map(async (row) => ({ ...await enrich(row), canEditConfig: role === 'admin' })));
}

export async function listTeamSharedBotDevboxes(teamId: number, actorIds: string[]): Promise<Array<{
  agent_id: string; name: string | null; hostname: string | null; default_ai_agent_provider: string | null; status: 'online' | 'offline';
}>> {
  await requireTeamBotAccess(teamId, actorIds, false);
  return queryWeaconRows(
    `SELECT agent.agent_id, agent.name, agent.hostname, agent.default_ai_agent_provider,
      CASE WHEN agent.device_type = 'local'
        THEN IF(agent.connection_status = 'connected' AND TIMESTAMPDIFF(SECOND, agent.last_connected_at, CURRENT_TIMESTAMP) <= 300, 'online', 'offline')
        WHEN TIMESTAMPDIFF(SECOND, agent.last_report_at, CURRENT_TIMESTAMP) <= 300 THEN 'online' ELSE 'offline' END AS status
      FROM weacon_devbox_team_shares share JOIN weacon_agents agent ON agent.agent_id = share.agent_id
      WHERE share.team_id = ? ORDER BY agent.name, agent.hostname, agent.agent_id`, [teamId],
  );
}

export async function createTeamBot(ownerSsoId: string, actorIds: string[], teamId: number, appId: string, appSecret: string): Promise<UserBot> {
  await ensureWeaconSchema();
  await requireTeamBotAccess(teamId, actorIds, true);
  const owner = await getUserBySsoId(ownerSsoId);
  if (!owner?.email) throw new Error('当前用户没有可用于确认飞书身份的邮箱');
  const [, ownerOpenId] = await Promise.all([
    fetchLarkAppMetadata(appId, appSecret),
    resolveLarkOpenIdByEmail(appId, appSecret, owner.email),
  ]);
  const existing = await queryOneWeaconRow<{ id: number }>('SELECT id FROM weacon_user_bots WHERE app_id = ?', [appId]);
  if (existing) throw new Error('该飞书应用已绑定到其他机器人');
  await executeWeacon(
    `INSERT INTO weacon_user_bots (scope, team_id, owner_sso_id, app_id, app_secret_encrypted, owner_open_id, conversation_enabled)
     VALUES ('team', ?, ?, ?, ?, ?, 1)`,
    [teamId, ownerSsoId, appId, encryptBotSecret(appSecret), ownerOpenId],
  );
  const row = await queryOneWeaconRow<UserBotRow>(
    `SELECT * FROM weacon_user_bots WHERE scope = 'team' AND team_id = ? AND app_id = ?`, [teamId, appId],
  );
  if (!row) throw new Error('机器人保存后读取失败');
  await executeWeacon(
    `INSERT INTO weacon_user_bot_connections (bot_id, config_version, status) VALUES (?, ?, 'connecting')`,
    [row.id, row.config_version],
  );
  return { ...await enrich(row), canEditConfig: true };
}

export async function updateTeamBotDevboxes(input: {
  actor: BotActor; botId: number; teamId: number; agentIds: string[]; expectedConfigVersion?: number;
}): Promise<UserBot> {
  const bot = await getEditableBotRow(input.actor, input.botId);
  if (bot.scope !== 'team' || Number(bot.team_id) !== input.teamId) throw new BotConfigError(404, '机器人不存在');
  const unique = await validateTeamBotDevboxes(bot, input.agentIds);
  await withWeaconTransaction(async (transaction) => {
    await lockEditableBot(transaction, input.actor, bot, input.expectedConfigVersion);
    await replaceTeamBotDevboxes(transaction, bot.id, unique);
    await transaction.execute('UPDATE weacon_user_bots SET config_version = config_version + 1 WHERE id = ?', [bot.id]);
  });
  const updated = await getUserBotRow(bot.owner_sso_id, bot.id);
  if (!updated) throw new Error('机器人配置保存后读取失败');
  return { ...await enrich(updated), canEditConfig: true };
}
