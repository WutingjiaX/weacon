import { authorizedDigitalEmployee } from '../user-bot-gateway/digital-employees';
import 'server-only';
import { queryWeaconRows, queryOneWeaconRow } from '../rds';
import { botContextSchemaAvailable } from '../rds/schema';

export class BotContextError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
export interface BotContextSource { agentId: string; taskId: string; chatId: string; provider: string; turnId: string }
export interface BotContextAccess {
  source: BotContextSource; botId: string; appId: string;
  ownerIds: string[]; actorIds: string[]; isOwner: boolean; sourceTeamId: string | null;
  allowCrossTeam: boolean;
}

async function identityIds(ssoId: string): Promise<string[]> {
  const rows = await queryWeaconRows<{ sso_id: string }>(
    `SELECT candidate.sso_id FROM weacon_users candidate JOIN weacon_users actor ON actor.sso_id = ?
      WHERE candidate.sso_id = actor.sso_id OR (actor.email <> '' AND LOWER(candidate.email) = LOWER(actor.email))`, [ssoId]);
  return [...new Set([ssoId, ...rows.map((row) => row.sso_id)])];
}

/** The actual turn sender is recovered from Platform records, never from CLI parameters. */
export async function authorizeBotContextSource(source: BotContextSource): Promise<BotContextAccess> {
  if (!await botContextSchemaAvailable()) throw new BotContextError('Bot 历史召回需要 migration 065', 503);
  const bot = await queryOneWeaconRow<{
    bot_id: string; app_id: string; bot_team_id?: number | null; owner_sso_id: string; owner_open_id: string | null;
    allow_group_mentions_from_others: number; allow_cross_team_group_mentions: number; team_id: string | null; allow_shared_continue: number;
  }>(
    `SELECT origin.bot_id, bot.app_id, bot.team_id AS bot_team_id, bot.owner_sso_id, bot.owner_open_id,
            bot.allow_group_mentions_from_others, bot.allow_cross_team_group_mentions, requirement.team_id, chat.allow_shared_continue
       FROM weacon_bot_chat_origins origin
       JOIN weacon_user_bots bot ON bot.id = origin.bot_id AND bot.conversation_enabled = 1
       JOIN weacon_task_chats chat ON chat.chat_id = origin.chat_id AND chat.owner_sso_id = bot.owner_sso_id
       JOIN weacon_tasks task ON task.task_id = chat.task_id
       LEFT JOIN weacon_requirements requirement ON requirement.id = origin.requirement_id
      WHERE chat.chat_id = ? AND chat.task_id = ? AND chat.provider = ? AND task.agent_id = ?
        AND task.archived_at IS NULL AND task.status <> 'deleting'`,
    [source.chatId, source.taskId, source.provider, source.agentId]);
  if (!bot) throw new BotContextError('当前 Chat 不是可召回历史的 Bot 对话', 403);
  const message = await queryOneWeaconRow<{ sender_kind: string | null; sender_sso_id: string | null; sender_open_id: string; digital_employee_json?: unknown }>(
    `SELECT message.* FROM weacon_user_bot_messages message
       LEFT JOIN weacon_chat_message_queue queued ON queued.chat_id = message.target_chat_id
         AND queued.message_id = CONCAT('user-bot:', message.id)
      WHERE message.bot_id = ? AND message.target_chat_id = ?
        AND (message.action_id = ? OR queued.action_id = ?) LIMIT 1`, [bot.bot_id, source.chatId, source.turnId, source.turnId]);
  const employee = message?.digital_employee_json
    ? await authorizedDigitalEmployee({ ownerSsoId: bot.owner_sso_id, teamId: bot.bot_team_id }, message) : null;
  let actor: string | null = employee?.ownerSsoId ?? null;
  if (message && !employee) {
    if (message.sender_kind !== 'app') actor = message.sender_sso_id
      || (bot.owner_open_id && message.sender_open_id === bot.owner_open_id ? bot.owner_sso_id : null);
  } else if (!message) {
    const attribution = await queryOneWeaconRow<{ actor_sso_id: string }>(
      'SELECT actor_sso_id FROM weacon_chat_message_attributions WHERE chat_id = ? AND action_id = ? LIMIT 1', [source.chatId, source.turnId]);
    actor = attribution?.actor_sso_id ?? null;
  }
  if (!actor) throw new BotContextError('无法确认本轮真人发起人，不允许跨群召回', 403);
  const [ownerIds, actorIds] = await Promise.all([identityIds(bot.owner_sso_id), identityIds(actor)]);
  const isOwner = ownerIds.some((id) => actorIds.includes(id));
  if (!isOwner && !bot.allow_group_mentions_from_others) throw new BotContextError('Bot 未允许协作者召回历史', 403);
  if (!isOwner && !message && !bot.allow_shared_continue) throw new BotContextError('来源 Chat 的分享续聊已关闭', 403);
  return { source, botId: String(bot.bot_id), appId: bot.app_id, ownerIds, actorIds, isOwner,
    sourceTeamId: bot.team_id === null ? null : String(bot.team_id), allowCrossTeam: Boolean(bot.allow_cross_team_group_mentions) };
}

/** Applies to list metadata and session bytes alike; no per-row authorization queries. */
export function botContextPredicates(access: BotContextAccess): { sql: string; params: unknown[] } {
  const clauses = ["origin.bot_id = ?", "origin.chat_type = 'group'", 'requirement.deleted_at IS NULL',
    'team.archived_at IS NULL', 'chat.owner_sso_id = bot.owner_sso_id', 'origin.chat_id <> ?'];
  const params: unknown[] = [access.botId, access.source.chatId];
  for (const ids of access.isOwner ? [access.ownerIds] : [access.ownerIds, access.actorIds]) {
    clauses.push(`EXISTS (SELECT 1 FROM weacon_team_members member WHERE member.team_id = requirement.team_id AND member.user_id IN (${ids.map(() => '?').join(',')}))`);
    params.push(...ids);
  }
  if (!access.isOwner && !access.allowCrossTeam) { clauses.push('requirement.team_id = ?'); params.push(access.sourceTeamId); }
  return { sql: clauses.join(' AND '), params };
}

export const BOT_CONTEXT_JOINS = `FROM weacon_bot_chat_origins origin
  JOIN weacon_user_bots bot ON bot.id = origin.bot_id AND bot.conversation_enabled = 1
  JOIN weacon_task_chats chat ON chat.chat_id = origin.chat_id
  JOIN weacon_tasks task ON task.task_id = chat.task_id
  JOIN weacon_requirements requirement ON requirement.id = origin.requirement_id
  JOIN weacon_teams team ON team.id = requirement.team_id
  LEFT JOIN weacon_user_bot_group_worktrees binding ON binding.bot_id = origin.bot_id AND binding.feishu_chat_id = origin.feishu_chat_id`;

export async function loadBotContextSession(access: BotContextAccess, chatId: string) {
  const predicate = botContextPredicates(access);
  const row = await queryOneWeaconRow<{
    taskId: string; chatId: string; sessionId: string | null; provider: string; agentId: string;
    requirementName: string; groupId: string; chatName: string | null;
  }>(`SELECT chat.task_id AS taskId, chat.chat_id AS chatId, chat.session_id AS sessionId,
      chat.provider, task.agent_id AS agentId, requirement.name AS requirementName,
      origin.feishu_chat_id AS groupId, chat.title AS chatName
    ${BOT_CONTEXT_JOINS} WHERE ${predicate.sql} AND chat.chat_id = ?`, [...predicate.params, chatId]);
  if (!row) throw new BotContextError('目标 Chat 不属于当前 Bot 的可访问群聊历史', 404);
  return row;
}

/** Resolve native IDs strictly inside the same Bot ACL; never use the public lookup. */
export async function resolveBotContextSession(access: BotContextAccess, sessionId?: string, provider?: string, chatId?: string) {
  if (!sessionId) return loadBotContextSession(access, chatId!);
  const predicate = botContextPredicates(access);
  const rows = await queryWeaconRows<{ chatId: string }>(`SELECT chat.chat_id AS chatId ${BOT_CONTEXT_JOINS}
    WHERE ${predicate.sql} AND chat.session_id = ?${provider ? ' AND chat.provider = ?' : ''}${chatId ? ' AND chat.chat_id = ?' : ''} LIMIT 2`,
  [...predicate.params, sessionId, ...(provider ? [provider] : []), ...(chatId ? [chatId] : [])]);
  if (!rows.length) throw new BotContextError('session not found in current Bot scope', 404);
  if (rows.length !== 1) throw new BotContextError('ambiguous session ID; specify provider and chat', 409);
  return loadBotContextSession(access, rows[0].chatId);
}
