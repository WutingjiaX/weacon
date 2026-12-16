import 'server-only';

import type { SessionIdentity } from '../auth';
import { queryWeaconRows } from '../rds';
import { ensureDevboxSharingSchema, ensureTaskRequirementSchema, localChatsSchemaAvailable } from '../rds/schema';
import { teamActorIds } from '../teams/http';
import { searchBotMetadata } from './metadata-bots';
import { compareSearchResults, searchSnippet, searchUpdatedAt } from './metadata-format';
import { metadataQuery, type MetadataType } from './metadata-query';
import { searchSessions } from './sessions';
import type { MetadataSearchType, SearchResponse, SearchResult } from './types';

interface MetadataRow {
  id: string | number;
  title: string | null;
  snippet?: string | null;
  team_id?: number | null;
  team_name?: string | null;
  task_id?: string;
  task_name?: string;
  agent_id?: string;
  source_task_id?: string | null;
  source_owner_sso_id?: string | null;
  workspace_kind?: string;
  requirement_id?: number | null;
  can_use_devbox?: number | boolean;
  updated_at?: string | Date;
  branch_name?: string | null;
  repos?: string | null;
  search_task_id?: string;
}

function resultFromRow(row: MetadataRow, type: MetadataType, query: string, actorIds: string[]): SearchResult {
  const id = String(row.id);
  let href: string;
  let subtitle: string | undefined;
  if (type === 'task') {
    href = !row.can_use_devbox && row.team_id && row.requirement_id
      ? `/requirements?requirement=${row.requirement_id}`
      : `/tasks?task=${encodeURIComponent(id)}&view=board`;
    subtitle = row.team_name || 'Task';
  } else if (type === 'chat') {
    // Initiators see a remote collaboration attached to their source Task; storage stays on the actual Task.
    const taskId = row.source_task_id && actorIds.includes(row.source_owner_sso_id ?? '')
      ? row.source_task_id : row.task_id;
    href = row.workspace_kind === 'feature' && row.requirement_id && row.team_id
      ? `/requirements?requirement=${row.requirement_id}&chat=${encodeURIComponent(id)}`
      : `/tasks?task=${encodeURIComponent(taskId ?? '')}&chat=${encodeURIComponent(id)}`;
    subtitle = row.task_name;
  } else if (type === 'requirement') {
    href = `/requirements?requirement=${encodeURIComponent(id)}`;
    subtitle = row.team_name || '需求';
  } else {
    href = `/scheduled-tasks?schedule=${encodeURIComponent(id)}`;
    subtitle = '定时任务';
  }
  return {
    id, type, title: row.title?.trim() || (type === 'chat' ? '未命名 Chat' : id),
    subtitle, href, snippet: searchSnippet(row.snippet, query),
    ...(type !== 'schedule' && row.team_id != null ? { teamId: Number(row.team_id) } : {}),
    updatedAt: searchUpdatedAt(row.updated_at),
    ...(type === 'task' || type === 'chat' ? { matchedFields: [
      [type === 'task' ? 'Task 名称' : 'Chat 标题', row.title],
      [type === 'task' ? 'Task ID' : 'Chat ID', id],
      ...(type === 'task' ? [['Task 描述', row.snippet], ['分支', row.branch_name], ['仓库', row.repos]] : []),
    ].flatMap(([field, text]) => typeof text === 'string' && text.toLocaleLowerCase().includes(query.toLocaleLowerCase())
      ? [{ field: field!, text: searchSnippet(text, query)! }] : []) } : {}),
    ...(type === 'chat' ? { chat: {
      id, title: row.title?.trim() || '未命名 Chat', taskId: row.task_id ?? '', taskName: row.task_name ?? '', href,
      ...(row.team_id != null ? { teamId: Number(row.team_id) } : {}),
    } } : {}),
  };
}

/** Ordinary metadata is ACL-scoped; Session ID lookup is an explicit global sharing category. */
export async function searchMetadata(
  identity: SessionIdentity,
  query: string,
  type: MetadataSearchType,
  limit?: number,
): Promise<SearchResponse> {
  const term = query.trim();
  if (type === 'session') return searchSessions(identity, term, limit);
  const actorIds = teamActorIds(identity);
  if (!term || !actorIds.length) return { results: [], hasMore: false, warnings: [] };
  const boundedLimit = limit != null && Number.isFinite(limit)
    ? Math.min(30, Math.max(1, Math.trunc(limit))) : 30;
  await Promise.all([ensureTaskRequirementSchema(), ensureDevboxSharingSchema()]);
  const localSchemaReady = await localChatsSchemaAvailable();
  const kinds: Array<MetadataType | 'bot' | 'session'> = type === 'all'
    ? ['session', 'task', 'chat', 'schedule', 'requirement', 'bot'] : [type];
  const pages = await Promise.all(kinds.map(async (kind) => {
    if (kind === 'session') return { kind, ...await searchSessions(identity, term, boundedLimit) };
    if (kind === 'bot') return { kind, ...await searchBotMetadata(actorIds, term, boundedLimit) };
    const statement = metadataQuery(kind, actorIds, term, boundedLimit, undefined, localSchemaReady);
    if (!statement) return { kind, results: [] as SearchResult[], hasMore: false, warnings: [] as string[] };
    const rows = await queryWeaconRows<MetadataRow>(statement.sql, statement.params);
    const results = rows.slice(0, boundedLimit).map((row) => resultFromRow(row, kind, term, actorIds));
    const warnings: string[] = [];
    if (kind === 'task' && results.length) {
      // One bounded batch, with an independent limit and Chat ACL per Task.
      // Owning a Task alone must never grant discovery of its private Chats.
      const queries = results.map((result) => ({ id: result.id,
        ...metadataQuery('chat', actorIds, '', 30, result.id, localSchemaReady)!,
      }));
      try {
        const children = await queryWeaconRows<MetadataRow>(queries.map(({ sql }) =>
          `SELECT search_task_chat.*, ? AS search_task_id FROM (${sql}) search_task_chat`).join(' UNION ALL '),
        queries.flatMap(({ id, params }) => [id, ...params]));
        for (const result of results) {
          const matches = children.filter((row) => row.search_task_id === result.id);
          result.chats = matches.slice(0, 30).map((row) => resultFromRow(row, 'chat', term, actorIds).chat!);
          if (matches.length > 30) warnings.push(`Task「${result.title}」仅展示最近 30 个可访问 Chat，可补充关键词缩小范围。`);
        }
      } catch {
        warnings.push('部分 Task 的 Chat 关联暂未完成加载，请重试。');
      }
    }
    return {
      kind,
      results,
      hasMore: rows.length > boundedLimit, warnings,
    };
  }));
  return {
    results: pages.flatMap((page) => page.results).sort((left, right) => compareSearchResults(left, right, term)),
    hasMore: pages.some((page) => page.hasMore),
    hasMoreTypes: pages.filter((page) => page.hasMore).map((page) => page.kind),
    warnings: [...new Set(pages.flatMap((page) => page.warnings))],
  };
}
