import 'server-only';

import { randomUUID } from 'node:crypto';
import { buildAgentNotificationCard } from '../lark/cards';
import { sendGroupCardMessage } from '../lark/messages';
import { queryOneWeaconRow } from '../rds';
import { getWebhookUserBotNotificationConfig } from '../user-bots/registry';
import { sendUserBotCardMessage } from '../user-bots/lark-app';

export type BotNotifyLevel = 'info' | 'success' | 'warning' | 'error';

export class BotNotifyWebhookError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

interface TargetInput {
  taskid?: unknown;
  requirementid?: unknown;
  groupid?: unknown;
  meegoid?: unknown;
}

interface RequirementTargetRow {
  requirement_id: number;
  group_id: string | null;
}

function optionalString(value: unknown, name: string, maxLength = 128): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new BotNotifyWebhookError(`${name} must be a string`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    throw new BotNotifyWebhookError(`${name} must contain 1-${maxLength} characters`);
  }
  return normalized;
}

function optionalBotId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new BotNotifyWebhookError('botid must be a string');
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (normalized.length > 128) throw new BotNotifyWebhookError('botid must contain at most 128 characters');
  return normalized;
}

function positiveId(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = typeof value === 'number' ? value : Number(optionalString(value, name, 32));
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new BotNotifyWebhookError(`${name} must be a positive integer`);
  return parsed;
}

export async function resolveBotNotifyGroup(input: TargetInput): Promise<{ groupId: string; requirementId?: number }> {
  const taskId = optionalString(input.taskid, 'taskid', 64);
  const requirementId = positiveId(input.requirementid, 'requirementid');
  const groupId = optionalString(input.groupid, 'groupid');
  const meegoId = optionalString(input.meegoid, 'meegoid');
  const targetCount = [taskId, requirementId, groupId, meegoId].filter((value) => value !== undefined).length;
  if (targetCount !== 1) {
    throw new BotNotifyWebhookError('exactly one of taskid, requirementid, groupid, or meegoid is required');
  }
  if (groupId) {
    if (!/^oc_[A-Za-z0-9_-]+$/.test(groupId)) throw new BotNotifyWebhookError('groupid must be a valid Feishu chat ID');
    return { groupId };
  }

  let target: RequirementTargetRow | null;
  if (taskId) {
    target = await queryOneWeaconRow<RequirementTargetRow>(
      `SELECT r.id AS requirement_id, r.feishu_chat_id AS group_id
         FROM weacon_tasks t
         JOIN weacon_requirements r ON r.id = t.requirement_id AND r.deleted_at IS NULL
        WHERE t.task_id = ?`,
      [taskId],
    );
  } else if (requirementId) {
    target = await queryOneWeaconRow<RequirementTargetRow>(
      `SELECT id AS requirement_id, feishu_chat_id AS group_id
         FROM weacon_requirements WHERE id = ? AND deleted_at IS NULL`,
      [requirementId],
    );
  } else {
    target = await queryOneWeaconRow<RequirementTargetRow>(
      `SELECT r.id AS requirement_id, r.feishu_chat_id AS group_id
         FROM weacon_requirement_meego_links ml
         JOIN weacon_requirements r ON r.id = ml.requirement_id AND r.deleted_at IS NULL
        WHERE ml.work_item_id = ? AND ml.source_kind = 'api'`,
      [meegoId!],
    );
  }
  if (!target) throw new BotNotifyWebhookError('notification target was not found', 404);
  if (!target.group_id) throw new BotNotifyWebhookError('the target requirement has no Feishu group ID', 409);
  return { groupId: target.group_id, requirementId: Number(target.requirement_id) };
}

export async function sendBotNotifyWebhook(input: TargetInput & {
  botid?: unknown;
  title?: unknown;
  message?: unknown;
  json?: unknown;
  level?: unknown;
}) {
  const botId = optionalBotId(input.botid);
  const title = optionalString(input.title ?? 'Weacon notification', 'title', 120)!;
  const levelCandidate = optionalString(input.level ?? 'info', 'level', 16)!;
  if (!['info', 'success', 'warning', 'error'].includes(levelCandidate)) {
    throw new BotNotifyWebhookError('level must be one of: info, success, warning, error');
  }
  if (input.message !== undefined && input.json !== undefined) {
    throw new BotNotifyWebhookError('message and json cannot both be provided');
  }
  const rawMessage = input.message !== undefined
    ? input.message
    : typeof input.json === 'string'
      ? input.json
      : input.json === undefined
        ? undefined
        : JSON.stringify(input.json, null, 2);
  const message = optionalString(rawMessage, input.message !== undefined ? 'message' : 'json', 4_000);
  if (!message) throw new BotNotifyWebhookError('message or json is required');

  const target = await resolveBotNotifyGroup(input);
  const eventId = randomUUID();
  const card = buildAgentNotificationCard({
    title,
    message,
    level: levelCandidate as BotNotifyLevel,
    devboxName: 'Weacon Webhook',
  });
  let messageId: string | undefined;
  if (botId) {
    const bot = await getWebhookUserBotNotificationConfig(botId);
    if (!bot) throw new BotNotifyWebhookError('the requested User Bot was not found', 404);
    messageId = await sendUserBotCardMessage({
      appId: bot.appId,
      appSecret: bot.appSecret,
      receiveId: target.groupId,
      receiveIdType: 'chat_id',
      card,
      idempotencyKey: eventId,
    });
  } else {
    messageId = await sendGroupCardMessage(target.groupId, card, eventId);
  }
  return { eventId, messageId, bot: botId ? 'user' : 'platform', botId, ...target };
}
