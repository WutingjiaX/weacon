import 'server-only';

import type { SessionIdentity } from '../auth';
import { queryOneWeaconRow, type WeaconTransaction } from '../rds';
import { teamActorIds } from '../teams/http';
import type { UserBotRow } from './registry';
import { requireTeamBotAccess } from './team-access';
import { BotConfigError, parseExpectedConfigVersion } from './config-errors';
export { BotConfigError, parseExpectedConfigVersion } from './config-errors';
export type BotActor = SessionIdentity;

async function requireBotEdit(actor: BotActor, bot: UserBotRow, query = queryOneWeaconRow): Promise<void> {
  if (bot.scope === 'team') {
    if (bot.team_id == null) throw new BotConfigError(403, '机器人团队归属无效');
    await requireTeamBotAccess(bot.team_id, teamActorIds(actor), true, query);
  } else if (bot.scope !== 'user' || bot.owner_sso_id !== actor.ssoId) {
    throw new BotConfigError(404, '机器人不存在');
  }
}

export async function getEditableBotRow(actor: BotActor, botId: number): Promise<UserBotRow> {
  const bot = await queryOneWeaconRow<UserBotRow>('SELECT * FROM weacon_user_bots WHERE id = ?', [botId]);
  if (!bot) throw new BotConfigError(404, '机器人不存在');
  await requireBotEdit(actor, bot);
  return bot;
}

/** Recheck authorization and version before the first write, using the locked database row. */
export async function lockEditableBot(
  transaction: WeaconTransaction, actor: BotActor, snapshot: UserBotRow, expectedConfigVersion?: number,
): Promise<UserBotRow> {
  const bot = await transaction.queryOne<UserBotRow>('SELECT * FROM weacon_user_bots WHERE id = ? FOR UPDATE', [snapshot.id]);
  if (!bot) throw new BotConfigError(404, '机器人不存在');
  await requireBotEdit(actor, bot, transaction.queryOne.bind(transaction));
  const expected = parseExpectedConfigVersion(expectedConfigVersion) ?? Number(snapshot.config_version);
  if (Number(bot.config_version) !== expected || bot.scope !== snapshot.scope
    || bot.team_id !== snapshot.team_id || bot.owner_sso_id !== snapshot.owner_sso_id) {
    throw new BotConfigError(409, '机器人配置已被其他管理员或操作更新，请刷新后重试');
  }
  return bot;
}
