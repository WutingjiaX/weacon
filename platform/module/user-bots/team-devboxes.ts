import 'server-only';

import { queryWeaconRows, type WeaconTransaction } from '../rds';
import type { UserBotRow } from './registry';
import { BotConfigError } from './config-errors';

export async function validateTeamBotDevboxes(bot: UserBotRow, values: unknown): Promise<string[]> {
  if (bot.scope !== 'team' || bot.team_id == null) throw new BotConfigError(400, '仅团队机器人支持共享 DevBox 池');
  if (!Array.isArray(values) || !values.every((value) => typeof value === 'string' && value.trim())) {
    throw new BotConfigError(400, 'DevBox 列表格式无效');
  }
  const unique = [...new Set(values.map((value: string) => value.trim()))];
  if (!unique.length) throw new BotConfigError(400, '团队机器人至少需要选择一个共享 DevBox');
  if (unique.length > 50) throw new BotConfigError(400, '团队机器人最多关联 50 个 DevBox');
  const placeholders = unique.map(() => '?').join(',');
  const available = await queryWeaconRows<{ agent_id: string }>(
    `SELECT agent_id FROM weacon_devbox_team_shares WHERE team_id = ? AND agent_id IN (${placeholders})`, [bot.team_id, ...unique],
  );
  if (available.length !== unique.length) throw new BotConfigError(400, '包含未共享给当前团队的 DevBox');
  return unique;
}

export async function replaceTeamBotDevboxes(transaction: WeaconTransaction, botId: number, agentIds: string[]): Promise<void> {
  await transaction.execute('DELETE FROM weacon_user_bot_devboxes WHERE bot_id = ?', [botId]);
  for (const [position, agentId] of agentIds.entries()) {
    await transaction.execute('INSERT INTO weacon_user_bot_devboxes (bot_id, agent_id, position) VALUES (?, ?, ?)', [botId, agentId, position]);
  }
}
