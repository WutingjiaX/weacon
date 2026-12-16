import 'server-only';

import type { SessionIdentity } from '../auth';
import { queryWeaconRows } from '../rds';
import { searchUpdatedAt } from './metadata-format';
import { escapeSearchLike } from './metadata-query';
import type { SearchResponse, SearchResult } from './types';

interface SessionRow {
  chat_id: string;
  task_id: string;
  session_id: string;
  title: string | null;
  task_name: string | null;
  provider: string;
  updated_at?: string | Date;
}

function boundedLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.min(30, Math.max(1, Math.trunc(limit))) : 30;
}

/** Session IDs are a platform-wide sharing lookup for authenticated users.
 * Keep this exception separate from title, Task and transcript discovery ACLs.
 */
export function sessionSearchQuery(query: string, limit: number) {
  const literal = query.toLocaleLowerCase();
  const escaped = escapeSearchLike(literal);
  return {
    sql: `SELECT chat.chat_id, chat.task_id, chat.session_id, chat.title,
        chat.provider, chat.updated_at, task.name AS task_name
      FROM weacon_task_chats chat
      JOIN weacon_tasks task ON task.task_id = chat.task_id
      JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      WHERE chat.chat_kind <> 'temporary-chat' AND chat.session_id IS NOT NULL AND TRIM(chat.session_id) <> ''
        AND LOWER(chat.session_id) LIKE ? ESCAPE '!'
      ORDER BY CASE WHEN LOWER(chat.session_id) = ? THEN 0
        WHEN LOWER(chat.session_id) LIKE ? ESCAPE '!' THEN 1 ELSE 2 END,
        chat.updated_at DESC, chat.chat_id ASC LIMIT ${boundedLimit(limit) + 1}`,
    params: [`%${escaped}%`, literal, `${escaped}%`],
  };
}

const PROVIDER_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code', codex: 'Codex', traex: 'TraeX', pi: 'Pi', dsh: 'DSH',
};

/** Returns normal Chat deep links; viewing and mutations retain their existing checks. */
export async function searchSessions(identity: SessionIdentity, query: string, limit = 30): Promise<SearchResponse> {
  const term = query.trim();
  if (!identity.ssoId || !term) return { results: [], hasMore: false, warnings: [] };
  const bounded = boundedLimit(limit);
  const statement = sessionSearchQuery(term, bounded);
  const rows = await queryWeaconRows<SessionRow>(statement.sql, statement.params);
  const results: SearchResult[] = rows.slice(0, bounded).map((row) => ({
    id: row.chat_id,
    type: 'session',
    title: row.title?.trim() || '未命名 Chat',
    subtitle: [PROVIDER_NAMES[row.provider] ?? row.provider, row.task_name].filter(Boolean).join(' · '),
    snippet: `Session ID：${row.session_id}`,
    href: `/tasks?task=${encodeURIComponent(row.task_id)}&chat=${encodeURIComponent(row.chat_id)}`,
    matchedFields: [{ field: 'Session ID', text: row.session_id }],
    updatedAt: searchUpdatedAt(row.updated_at),
  }));
  return { results, hasMore: rows.length > bounded,
    hasMoreTypes: rows.length > bounded ? ['session'] : [], warnings: [] };
}
