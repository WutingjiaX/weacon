import 'server-only';

import type { WeaconTransaction } from '../rds';
import { BotConfigError } from './config-errors';

export async function lockBotRepositoryTemplate(
  transaction: WeaconTransaction,
  templateId: number,
  teamId?: number | null,
): Promise<void> {
  const template = await transaction.queryOne<{ team_id: number }>(
    'SELECT team_id FROM weacon_requirement_templates WHERE id = ? FOR UPDATE',
    [templateId],
  );
  if (!template) throw new BotConfigError(400, '仓库模板不存在或已被删除，请刷新后重试');
  if (teamId !== undefined && Number(template.team_id) !== Number(teamId)) {
    throw new BotConfigError(400, '仓库模板不属于机器人所属团队');
  }
}
