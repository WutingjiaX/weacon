import 'server-only';

import { resolveChatInitiators } from '../../app/lib/chatInitiators';
import { queryWeaconRows, queryOneWeaconRow } from '../rds';
import { ensureTaskRequirementSchema } from '../rds/schema';
import { resolveRequirementForTask } from '../teams';
import type { ChatProvider } from './providers';

export interface UserSessionSource {
  chatId: string;
  taskId: string;
  agentId: string;
  ownerSsoId: string;
  sessionId: string;
  provider: ChatProvider;
  title: string | null;
}

/** Public picker metadata. The native session and its execution identity stay server-side. */
export interface UserMentionChat {
  kind: 'chat';
  id: string;
  chatId: string;
  chatKind: 'task-chat' | 'agent-chat';
  label: string;
  taskName: string;
  provider: ChatProvider;
  enabled: boolean;
  singleOnly?: true;
}

export interface UserSessionReferenceCandidate {
  kind: 'user';
  userId: string;
  label: string;
  name: string | null;
  email: string | null;
  avatar: string | null;
  chatCount: number;
  sessionCount: number;
  enabled: boolean;
  chats?: UserMentionChat[];
  sources: UserSessionSource[];
}

export interface UserReferenceSourceChat {
  chat_id: string;
  chat_kind: UserMentionChat['chatKind'];
  task_id: string;
  task_name: string;
  agent_id: string;
  owner_sso_id: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_avatar: string | null;
  parent_chat_id: string | null;
  inquiry_source_sso_id: string | null;
  inquiry_source_name: string | null;
  inquiry_source_email: string | null;
  inquiry_source_avatar: string | null;
  session_id: string | null;
  provider: ChatProvider;
  title: string | null;
}

/** Same initiator rule as the sidebar; execution ownership remains separate. */
export function aggregateUserSessionReferenceCandidates(
  chats: UserReferenceSourceChat[], actorIds: string[], currentChatId?: string, includeChats = false,
): UserSessionReferenceCandidate[] {
  const ownIds = new Set(actorIds.map((id) => id.trim().toLowerCase()).filter(Boolean));
  const initiators = resolveChatInitiators(chats, null);
  const grouped = new Map<string, UserSessionReferenceCandidate>();
  const seen = new Set<string>();
  for (const chat of chats) {
    if (chat.chat_id === currentChatId || seen.has(chat.chat_id)) continue;
    seen.add(chat.chat_id);
    const initiator = initiators.get(chat.chat_id);
    if (!initiator || [initiator.id, initiator.email].some((id) => id && ownIds.has(id.toLowerCase()))) continue;
    const key = initiator.id.toLowerCase();
    let candidate = grouped.get(key);
    if (!candidate) {
      candidate = { kind: 'user', userId: initiator.id,
        label: initiator.name || initiator.email || initiator.id, name: initiator.name ?? null,
        email: initiator.email ?? null, avatar: initiator.avatar ?? null,
        chatCount: 0, sessionCount: 0, enabled: false, sources: [], ...(includeChats ? { chats: [] } : {}) };
      grouped.set(key, candidate);
    }
    candidate.chatCount += 1;
    // Antigravity supports @Chat snapshots, but cannot be materialized in a User manifest.
    const singleOnly = chat.provider === 'antigravity';
    candidate.chats?.push({
      kind: 'chat', id: `chat:${chat.chat_id}`, chatId: chat.chat_id, chatKind: chat.chat_kind,
      label: chat.title?.trim() || '未命名会话', taskName: chat.task_name,
      provider: chat.provider, enabled: Boolean(chat.session_id), ...(singleOnly ? { singleOnly: true } : {}),
    });
    if (!chat.session_id || singleOnly) continue;
    candidate.sources.push({ chatId: chat.chat_id, taskId: chat.task_id, agentId: chat.agent_id,
      ownerSsoId: chat.owner_sso_id, sessionId: chat.session_id, provider: chat.provider, title: chat.title });
    candidate.sessionCount += 1;
    candidate.enabled = true;
  }
  return [...grouped.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
}

export async function listUserSessionReferenceCandidates(input: {
  taskId: string; actorIds: string[]; currentChatId?: string; includeChats?: boolean;
}): Promise<UserSessionReferenceCandidate[]> {
  await ensureTaskRequirementSchema();
  const task = await queryOneWeaconRow<{ requirement_id: number | null }>(
    'SELECT requirement_id FROM weacon_tasks WHERE task_id = ?', [input.taskId],
  );
  if (!task?.requirement_id) return [];
  await resolveRequirementForTask(task.requirement_id, input.actorIds);
  // Include archived tasks: their preserved native session is still a valid source.
  const chats = await queryWeaconRows<UserReferenceSourceChat>(
    `SELECT tc.chat_id, tc.chat_kind, tc.task_id, task.name AS task_name, task.agent_id, tc.owner_sso_id,
            owner.name AS owner_name, owner.email AS owner_email, owner.avatar AS owner_avatar,
            tc.parent_chat_id, tc.session_id, tc.provider, tc.title,
            collaboration.source_owner_sso_id AS inquiry_source_sso_id,
            initiator.name AS inquiry_source_name, initiator.email AS inquiry_source_email,
            initiator.avatar AS inquiry_source_avatar
       FROM weacon_task_chats tc
       JOIN weacon_tasks task ON task.task_id = tc.task_id
       LEFT JOIN weacon_users owner ON owner.sso_id = tc.owner_sso_id
       LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = tc.chat_id
       LEFT JOIN weacon_users initiator ON initiator.sso_id = collaboration.source_owner_sso_id
      WHERE task.requirement_id = ? AND task.workspace_kind = 'task'
        AND task.status <> 'deleting' AND tc.chat_kind IN ('task-chat', 'agent-chat')
        AND COALESCE(JSON_EXTRACT(tc.settings_json, '$.userReferencesDeleting'), false) <> true
      ORDER BY tc.created_at DESC, tc.id DESC`,
    [task.requirement_id],
  );
  // Accept both SSO and email forms even if the caller only knows one identity.
  const actorIds = [...new Set(input.actorIds.filter(Boolean))];
  const aliases = actorIds.length ? await queryWeaconRows<{ sso_id: string; email: string | null }>(
    `SELECT sso_id, email FROM weacon_users WHERE sso_id IN (${actorIds.map(() => '?').join(',')})
       OR email IN (${actorIds.map(() => '?').join(',')})`, [...actorIds, ...actorIds],
  ) : [];
  return aggregateUserSessionReferenceCandidates(chats,
    [...actorIds, ...aliases.flatMap((row) => [row.sso_id, row.email].filter((id): id is string => Boolean(id)))],
    input.currentChatId, input.includeChats);
}
