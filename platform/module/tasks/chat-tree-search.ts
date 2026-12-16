import 'server-only';
import type { SessionIdentity } from '../auth';
import { listAccessibleAgents } from '../agents/access';
import { queryWeaconRows } from '../rds';
import { localChatsSchemaAvailable } from '../rds/schema';
import { buildLocalChatDiscovery } from '../local-chats/discovery-policy.mjs';
import { providerLabel, type ChatProvider } from './providers';

interface SearchRow {
  id: number | string; chat_id: string; task_id: string; agent_id: string;
  title: string | null; provider: ChatProvider; session_id: string | null; task_name: string; agent_name: string;
}

/** Match browsable devices plus listChats' source collaborations; URL knowledge alone never grants discovery. */
export async function searchChatTree(identity: SessionIdentity, sourceChatId: string, query: string, after = '0') {
  if (!/^\d{1,20}$/.test(after)) throw new Error('无效分页参数');
  const text = query.trim().slice(0, 200);
  if (!text) return { items: [], nextCursor: null };
  const agents = await listAccessibleAgents(identity);
  if (!agents.length) return { items: [], nextCursor: null };
  const agentIds = agents.map((agent) => agent.agent_id);
  const placeholders = agentIds.map(() => '?').join(',');
  const discovery = buildLocalChatDiscovery([identity.ssoId], await localChatsSchemaAvailable());
  // Match the composer's subsequence search without treating user %/_ as wildcards.
  const pattern = `%${Array.from(text).map((char) => char.replace(/[\\%_]/g, '\\$&')).join('%')}%`;
  const rows = await queryWeaconRows<SearchRow>(
    `SELECT chat.id, chat.chat_id, chat.title, chat.provider, chat.session_id,
            task.task_id, task.agent_id, task.name AS task_name,
            COALESCE(NULLIF(agent.name, ''), agent.hostname, agent.agent_id) AS agent_name
       FROM weacon_task_chats chat
       JOIN weacon_tasks task ON task.task_id = chat.task_id
       JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      WHERE (task.agent_id IN (${placeholders}) OR EXISTS (
          SELECT 1 FROM weacon_chat_collaborations collaboration
          JOIN weacon_tasks source_task ON source_task.task_id = collaboration.source_task_id
          WHERE collaboration.chat_id = chat.chat_id AND collaboration.source_owner_sso_id = ?
            AND source_task.agent_id IN (${placeholders}) AND source_task.workspace_kind = 'task'
        ))
        AND task.workspace_kind IN ('task', 'local')
        AND chat.chat_kind <> 'temporary-chat' AND chat.chat_id <> ?
        AND ${discovery.sql} AND chat.id > ?
        AND (chat.title LIKE ? OR task.name LIKE ? OR agent.name LIKE ? OR agent.hostname LIKE ?)
      ORDER BY chat.id ASC LIMIT 51`,
    [...agentIds, identity.ssoId, ...agentIds, sourceChatId, ...discovery.params, after, pattern, pattern, pattern, pattern],
  );
  return {
    items: rows.slice(0, 50).map((row) => ({
      kind: 'chat' as const, id: `chat:${row.chat_id}`, chatId: row.chat_id, label: row.title || '未命名会话',
      provider: row.provider, taskId: row.task_id, agentId: row.agent_id, enabled: Boolean(row.session_id),
      detail: `${row.agent_name} / ${row.task_name} · ${providerLabel(row.provider)}${row.session_id ? '' : ' · 尚未生成 session'}`,
    })),
    nextCursor: rows.length > 50 ? String(rows[49].id) : null,
  };
}
