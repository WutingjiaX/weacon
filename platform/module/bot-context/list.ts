import 'server-only';
import { createHash } from 'node:crypto';
import { queryWeaconRows, queryOneWeaconRow } from '../rds';
import { BOT_CONTEXT_JOINS, BotContextError, botContextPredicates, type BotContextAccess } from './access';

export interface BotContextListOptions {
  query?: string; since?: string; until?: string; groupId?: string; requirementId?: string;
  order: 'asc' | 'desc'; limit: number; cursor?: string;
}
interface Cursor { scope: string; upperTime: string; upperId: string; time: string; id: string }
interface Row {
  chatId: string; chatName: string | null; createdAt: string | Date; provider: string;
  requirementId: string; requirementName: string; groupId: string; feishuGroupName: string | null; sessionId: string | null;
}
export function utcTimestamp(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(/(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value.replace(' ', 'T')}Z`).toISOString();
}
const sqlTime = (value: string) => utcTimestamp(value).replace('T', ' ').replace('Z', '');

export async function listBotContextChats(access: BotContextAccess, options: BotContextListOptions) {
  const predicate = botContextPredicates(access);
  const clauses = [predicate.sql];
  const params = [...predicate.params];
  if (options.query) {
    // Escape LIKE syntax with an explicit escape character independent of SQL mode.
    const query = `%${options.query.replace(/[!%_]/g, '!$&')}%`;
    clauses.push("(requirement.name LIKE ? ESCAPE '!' OR binding.feishu_chat_name LIKE ? ESCAPE '!' OR chat.title LIKE ? ESCAPE '!')");
    params.push(query, query, query);
  }
  for (const [key, column, comparison] of [
    ['since', 'origin.chat_created_at', '>='], ['until', 'origin.chat_created_at', '<'],
    ['groupId', 'origin.feishu_chat_id', '='], ['requirementId', 'origin.requirement_id', '='],
  ] as const) {
    if (options[key]) { clauses.push(`${column} ${comparison} ?`); params.push(key === 'since' || key === 'until' ? sqlTime(options[key]!) : options[key]); }
  }
  const scope = createHash('sha256').update(JSON.stringify({ botId: access.botId, sourceChatId: access.source.chatId,
    ...options, cursor: undefined, limit: undefined })).digest('hex');
  let cursor: Cursor | undefined;
  if (options.cursor) {
    try { cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8')) as Cursor; }
    catch { throw new BotContextError('invalid cursor'); }
    if (!cursor || ['scope', 'id', 'upperId', 'time', 'upperTime'].some((key) => typeof (cursor as unknown as Record<string, unknown>)[key] !== 'string')
      || cursor.scope !== scope || !/^[A-Za-z0-9_-]{1,64}$/.test(cursor.id) || !/^[A-Za-z0-9_-]{1,64}$/.test(cursor.upperId)
      || !Number.isFinite(Date.parse(cursor.time)) || !Number.isFinite(Date.parse(cursor.upperTime))) throw new BotContextError('cursor does not match this query');
  }
  const where = clauses.join(' AND ');
  const upper = cursor ? { time: cursor.upperTime, id: cursor.upperId } : await queryOneWeaconRow<{ time: string | Date; id: string }>(
    `SELECT origin.chat_created_at AS time, chat.chat_id AS id ${BOT_CONTEXT_JOINS}
      WHERE ${where} ORDER BY origin.chat_created_at DESC, chat.chat_id DESC LIMIT 1`, params);
  if (!upper) return { ok: true, bot: { id: access.botId, appId: access.appId }, items: [], hasMore: false, nextCursor: null };
  const upperTime = utcTimestamp(upper.time);
  clauses.push('(origin.chat_created_at < ? OR (origin.chat_created_at = ? AND chat.chat_id <= ?))');
  params.push(sqlTime(upperTime), sqlTime(upperTime), upper.id);
  if (cursor) {
    const comparison = options.order === 'asc' ? '>' : '<';
    clauses.push(`(origin.chat_created_at ${comparison} ? OR (origin.chat_created_at = ? AND chat.chat_id ${comparison} ?))`);
    params.push(sqlTime(cursor.time), sqlTime(cursor.time), cursor.id);
  }
  const direction = options.order === 'asc' ? 'ASC' : 'DESC';
  const rows = await queryWeaconRows<Row>(
    `SELECT chat.chat_id AS chatId, chat.title AS chatName, origin.chat_created_at AS createdAt,
            chat.provider, chat.session_id AS sessionId, origin.requirement_id AS requirementId,
            requirement.name AS requirementName, origin.feishu_chat_id AS groupId, binding.feishu_chat_name AS feishuGroupName
       ${BOT_CONTEXT_JOINS} WHERE ${clauses.join(' AND ')}
      ORDER BY origin.chat_created_at ${direction}, chat.chat_id ${direction} LIMIT ?`, [...params, options.limit + 1]);
  const hasMore = rows.length > options.limit;
  const items = rows.slice(0, options.limit).map((row) => ({
    chatId: row.chatId, chatName: row.chatName || '未命名对话', createdAt: utcTimestamp(row.createdAt), provider: row.provider,
    requirementId: String(row.requirementId), requirementName: row.requirementName,
    groupName: row.requirementName || row.feishuGroupName || row.groupId, groupId: row.groupId, hasSession: Boolean(row.sessionId),
  }));
  const last = items.at(-1);
  return { ok: true, bot: { id: access.botId, appId: access.appId }, items, hasMore,
    nextCursor: hasMore && last ? Buffer.from(JSON.stringify({ scope, upperTime, upperId: upper.id, time: last.createdAt, id: last.chatId } satisfies Cursor)).toString('base64url') : null };
}
