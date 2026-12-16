import 'server-only';

import type { SessionIdentity } from '../auth';
import { dispatchAction } from '../agents/registry';
import { queryWeaconRows } from '../rds';
import { ensureDevboxSharingSchema, localChatsSchemaAvailable } from '../rds/schema';
import { teamActorIds } from '../teams/http';
import { isChatProvider } from '../tasks/providers';
import { buildChatSearchVisibility, buildRequirementSearchVisibility, buildLocalChatDiscovery } from './visibility.mjs';
import type { SearchResponse, SearchResult, SearchSession } from './types';

const SESSION_LIMIT = 10_000;
const BATCH_SIZE = 400;
const AGENT_CONCURRENCY = 4;
const SEARCH_BUDGET_MS = 12_000;

interface SessionRow {
  chat_id: string;
  task_id: string;
  session_id: string;
  provider: string;
  title: string | null;
  task_name: string;
  agent_id: string;
  agent_name: string | null;
  agent_version?: string | null;
  agent_instance_id?: string | null;
  team_id: number | null;
  accessible_requirement_id: number | null;
  workspace_kind: string;
  source_task_id: string | null;
  source_owner_sso_id: string | null;
  updated_at: string | Date | null;
}

interface FileMatch { chatId: string; lineNumber: number; snippet: string }
interface AgentSearchResult {
  searchVersion?: unknown;
  matches?: unknown;
  truncated?: unknown;
  partialReason?: unknown;
  missingSessions?: unknown;
}

async function listSearchableSessions(identity: SessionIdentity, chatIds?: string[]): Promise<SearchSession[]> {
  await ensureDevboxSharingSchema();
  const visibility = buildChatSearchVisibility(teamActorIds(identity));
  const discovery = buildLocalChatDiscovery(teamActorIds(identity), await localChatsSchemaAvailable());
  const requirementVisibility = buildRequirementSearchVisibility(teamActorIds(identity));
  const idFilter = chatIds ? `AND chat.chat_id IN (${chatIds.map(() => '?').join(',')})` : '';
  const rows = await queryWeaconRows<SessionRow>(
    `SELECT chat.chat_id, chat.task_id, chat.session_id, chat.provider, chat.title,
            task.name AS task_name, task.agent_id,
            COALESCE(agent.name, agent.hostname) AS agent_name,
            agent.version AS agent_version, agent.instance_id AS agent_instance_id,
            requirement.team_id, task.workspace_kind, chat.updated_at,
            collaboration.source_task_id, collaboration.source_owner_sso_id,
            CASE WHEN ${requirementVisibility.sql} THEN requirement.id ELSE NULL END AS accessible_requirement_id
       FROM weacon_task_chats chat
       JOIN weacon_tasks task ON task.task_id = chat.task_id
       JOIN weacon_agents agent ON agent.agent_id = task.agent_id
       LEFT JOIN weacon_requirements requirement ON requirement.id = task.requirement_id
       LEFT JOIN weacon_teams team ON team.id = requirement.team_id
       LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = chat.chat_id
      WHERE chat.session_id IS NOT NULL AND chat.session_id <> '' AND ${visibility.sql} AND ${discovery.sql}
        ${idFilter}
      ORDER BY COALESCE(chat.last_user_message_at, chat.created_at) DESC, chat.id DESC
      LIMIT ${SESSION_LIMIT + 1}`,
    [...requirementVisibility.params, ...visibility.params, ...discovery.params, ...(chatIds ?? [])],
  );
  return rows.flatMap((row): SearchSession[] => {
    if (!isChatProvider(row.provider) || row.provider === 'dsh' || row.provider === 'antigravity') return [];
    const feature = row.workspace_kind === 'feature' && row.accessible_requirement_id != null;
    const taskId = row.source_task_id && teamActorIds(identity).includes(row.source_owner_sso_id ?? '')
      ? row.source_task_id : row.task_id;
    return [{
      chatId: row.chat_id, taskId: row.task_id, sessionId: row.session_id, provider: row.provider,
      agentId: row.agent_id, agentName: row.agent_name || '开发机',
      agentVersion: row.agent_version ?? undefined, agentInstanceId: row.agent_instance_id ?? undefined,
      title: row.title || '未命名对话', taskName: row.task_name,
      href: feature
        ? `/requirements?requirement=${row.accessible_requirement_id}&chat=${encodeURIComponent(row.chat_id)}`
        : `/tasks?task=${encodeURIComponent(taskId)}&chat=${encodeURIComponent(row.chat_id)}`,
      ...(feature && row.team_id != null ? { teamId: Number(row.team_id) } : {}),
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at ?? undefined,
    }];
  });
}

type Capability = 'supported' | 'unsupported' | 'unavailable';
const capabilities = new Map<string, { expiresAt: number; value: Promise<Capability> }>();

/** Old Agents log unknown action payloads. Probe without the user's query first. */
async function searchCapability(session: SearchSession): Promise<Capability> {
  const key = JSON.stringify([session.agentId, session.agentVersion, session.agentInstanceId]);
  const cached = capabilities.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  while (capabilities.size >= 500) capabilities.delete(capabilities.keys().next().value!);
  const value = (async (): Promise<Capability> => {
    try {
      const dispatch = await dispatchAction(session.agentId, {
        type: 'chat-search', payload: { query: 'weacon-search-capability-probe', sessions: [], limit: 1 },
      }, { timeoutMs: 2_000, persist: false, affectsCircuitBreaker: false });
      const body = dispatch.body as { ok?: boolean; result?: AgentSearchResult; error?: unknown } | null;
      if (dispatch.ok && body?.ok === true && body.result?.searchVersion === 1) return 'supported';
      if (typeof body?.error === 'string' && body.error.includes('unknown action type')) return 'unsupported';
    } catch { /* A disconnected device can be retried on the next search. */ }
    capabilities.delete(key);
    return 'unavailable';
  })();
  capabilities.set(key, { expiresAt: Date.now() + 30_000, value });
  return value;
}

function validMatch(value: unknown): value is FileMatch {
  if (!value || typeof value !== 'object') return false;
  const match = value as Partial<FileMatch>;
  return typeof match.chatId === 'string' && Number.isSafeInteger(match.lineNumber)
    && Number(match.lineNumber) > 0 && typeof match.snippet === 'string' && match.snippet.length <= 2_000;
}

/** Scan only server-authorized native sessions; never accept paths/IDs from the browser. */
export async function searchContent(
  identity: SessionIdentity,
  query: string,
  options: { signal?: AbortSignal; limit?: number } = {},
): Promise<SearchResponse> {
  const limit = Math.min(100, Math.max(1, options.limit ?? 30));
  const response: SearchResponse = { results: [], hasMore: false, warnings: [] };
  if (options.signal?.aborted) return response;
  const sessions = await listSearchableSessions(identity);
  if (sessions.length > SESSION_LIMIT) {
    response.hasMore = true;
    response.warnings.push(`会话较多，本次仅扫描最近 ${SESSION_LIMIT} 个会话。`);
  }
  const groups = new Map<string, SearchSession[]>();
  for (const session of sessions.slice(0, SESSION_LIMIT)) {
    const group = groups.get(session.agentId) ?? [];
    group.push(session);
    groups.set(session.agentId, group);
  }
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  const entries = [...groups.entries()];
  const matches: Array<{ session: SearchSession; match: FileMatch }> = [];
  const warnings = new Set(response.warnings);
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      if (options.signal?.aborted) return;
      if (Date.now() >= deadline) {
        warnings.add('部分聊天记录尚未完成搜索，请稍后重试。');
        response.hasMore = true;
        return;
      }
      const [agentId, group] = entries[next++];
      const name = group[0].agentName;
      const capability = await searchCapability(group[0]);
      if (capability !== 'supported') {
        warnings.add(capability === 'unsupported'
          ? `${name}：请升级 Weacon Agent 后搜索聊天记录。`
          : `${name}：聊天记录暂不可搜索，请检查连接后重试。`);
        continue;
      }
      let agentMatches = 0;
      for (let offset = 0; offset < group.length; offset += BATCH_SIZE) {
        if (options.signal?.aborted) return;
        if (Date.now() >= deadline || agentMatches >= limit) {
          response.hasMore = true;
          if (agentMatches < limit) warnings.add(`${name}：部分聊天记录尚未完成搜索。`);
          break;
        }
        const batch = group.slice(offset, offset + BATCH_SIZE);
        const allowed = new Map(batch.map((session) => [session.chatId, session]));
        try {
          const dispatch = await dispatchAction(agentId, {
            type: 'chat-search',
            payload: {
              query, limit,
              sessions: batch.map(({ chatId, taskId, sessionId, provider }) => ({ chatId, taskId, sessionId, provider })),
            },
          }, { timeoutMs: Math.min(6_000, Math.max(1, deadline - Date.now())), persist: false, affectsCircuitBreaker: false });
          const body = dispatch.body as { ok?: boolean; result?: AgentSearchResult; error?: unknown } | null;
          if (!dispatch.ok || body?.ok !== true || body.result?.searchVersion !== 1 || !Array.isArray(body.result.matches)) {
            const unsupported = typeof body?.error === 'string' && body.error.includes('unknown action type');
            warnings.add(unsupported
              ? `${name}：请升级 Weacon Agent 后搜索聊天记录。`
              : `${name}：聊天记录暂不可搜索，请检查连接后重试。`);
            break;
          }
          const perChat = new Map<string, number>();
          for (const match of body.result.matches.slice(0, limit)) {
            if (!validMatch(match)) continue;
            const session = allowed.get(match.chatId);
            if (!session || (perChat.get(match.chatId) ?? 0) >= 3) continue;
            perChat.set(match.chatId, (perChat.get(match.chatId) ?? 0) + 1);
            matches.push({ session, match });
            agentMatches++;
          }
          if (body.result.truncated === true) response.hasMore = true;
          if (typeof body.result.partialReason === 'string'
            && body.result.partialReason.split(',').some((reason) => !['result-limit', 'per-chat-limit'].includes(reason))) {
            warnings.add(`${name}：部分聊天记录尚未完成搜索，请稍后重试。`);
          }
          if (typeof body.result.missingSessions === 'number' && body.result.missingSessions > 0) {
            warnings.add(`${name}：部分会话文件暂不可读取。`);
          }
        } catch {
          warnings.add(`${name}：聊天记录暂不可搜索，请检查连接后重试。`);
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AGENT_CONCURRENCY, entries.length) }, worker));
  if (options.signal?.aborted) return { results: [], hasMore: false, warnings: [] };
  const order = new Map(sessions.map((session, index) => [session.chatId, index]));
  matches.sort((a, b) => (order.get(a.session.chatId) ?? 0) - (order.get(b.session.chatId) ?? 0)
    || a.match.lineNumber - b.match.lineNumber);
  // A team/DevBox share or session may change while another machine is scanning.
  // Recheck the exact selected sessions before disclosing any returned snippet.
  const selected = matches.slice(0, limit);
  const visible = selected.length
    ? new Map((await listSearchableSessions(identity, [...new Set(selected.map(({ session }) => session.chatId))]))
      .map((session) => [session.chatId, session]))
    : new Map<string, SearchSession>();
  const seen = new Set<string>();
  response.results = selected.flatMap(({ session, match }): SearchResult[] => {
    const current = visible.get(session.chatId);
    if (!current || current.sessionId !== session.sessionId || current.taskId !== session.taskId || current.agentId !== session.agentId) return [];
    const id = `${session.chatId}:${match.lineNumber}`;
    if (seen.has(id)) return [];
    seen.add(id);
    return [{
      id, type: 'message', title: current.title,
      subtitle: `${current.taskName} · ${current.agentName} · 第 ${match.lineNumber} 行`,
      snippet: match.snippet.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, 600),
      href: current.href, updatedAt: current.updatedAt,
      lineNumber: match.lineNumber,
      chat: { id: current.chatId, title: current.title, taskId: current.taskId,
        taskName: current.taskName, href: current.href,
        ...(current.teamId != null ? { teamId: current.teamId } : {}),
      },
      ...(current.teamId != null ? { teamId: current.teamId } : {}),
    }];
  });
  response.hasMore ||= matches.length > limit;
  response.warnings = [...warnings];
  return response;
}
