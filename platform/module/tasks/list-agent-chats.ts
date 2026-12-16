import 'server-only';

import { readConfigReference, type ConfigOwner } from '../agent-configs/store';
import type { AgentConfigConversation, AgentConfigConversationItem } from '../agent-configs/types';
import { devboxUsePredicate } from '../agents/access';
import type { SessionIdentity } from '../auth';
import { buildLocalChatDiscovery } from '../local-chats/discovery-policy.mjs';
import { queryWeaconRows } from '../rds';
import { agentChatSchemaAvailable, ensureDevboxSharingSchema, localAgentActivationsSchemaAvailable, localChatsSchemaAvailable } from '../rds/schema';
import { teamActorIds } from '../teams/http';
import type { TaskRepoSpec } from './registry';

export async function listAgentChats(
  actor: SessionIdentity, owner: ConfigOwner, legacyId: number,
): Promise<AgentConfigConversation[]> {
  return (await listAgentConversationItems(actor, owner, legacyId, false)).filter((chat) => chat.chatId !== null);
}

export async function listAgentConversationItems(
  actor: SessionIdentity, owner: ConfigOwner, legacyId: number, includeActivations = true,
): Promise<AgentConfigConversationItem[]> {
  const { globalId: configId } = await readConfigReference(actor, owner, legacyId);
  if (!await agentChatSchemaAvailable()) return [];
  await ensureDevboxSharingSchema();
  const actorIds = teamActorIds(actor);
  const actorSlots = actorIds.map(() => '?').join(',');
  const devboxAccess = devboxUsePredicate(actorIds);
  const localDiscovery = buildLocalChatDiscovery([actor.ssoId], await localChatsSchemaAvailable(), 'a');
  const activations = includeActivations && await localAgentActivationsSchemaAvailable();

  // History links grant access by Chat ID. Listing must have an independent discovery grant.
  // Mention-created children inherit the collaboration of their main Chat in the same Task.
  const rows = await queryWeaconRows<Omit<AgentConfigConversation, 'repos' | 'chatId' | 'source'> & { chatId: string | null;
    source: 'bot' | null;
    activationId: string | null; registration: 'pending_native' | 'failed' | null; registrationCode: string | null;
    sortAt: string; repos: TaskRepoSpec[] | string | null }>(
    `SELECT chat.chat_id AS chatId, chat.session_id AS sessionId, task.task_id AS taskId, task.name AS taskName,
            chat.owner_sso_id AS ownerId,
            COALESCE(NULLIF(chat_owner.name, ''), NULLIF(chat_owner.username, ''), NULLIF(chat_owner.email, ''), chat.owner_sso_id) AS ownerName,
            chat_owner.avatar AS ownerAvatar, chat.provider, chat.title, task.repos,
            CASE WHEN ref.source = 'bot' THEN 'bot' END AS source,
            ${activations ? 'started.activation_id' : 'NULL'} AS activationId,
            NULL AS registration, NULL AS registrationCode,
            ${activations ? 'COALESCE(started.created_at, ref.created_at)' : 'ref.created_at'} AS sortAt
       FROM weacon_agent_chat_refs ref
       JOIN weacon_task_chats chat ON chat.chat_id = ref.chat_id AND chat.task_id = ref.task_id
       JOIN weacon_tasks task ON task.task_id = chat.task_id
       JOIN weacon_agents a ON a.agent_id = task.agent_id
       LEFT JOIN weacon_users viewer ON viewer.sso_id = ?
       LEFT JOIN weacon_users chat_owner ON chat_owner.sso_id = chat.owner_sso_id
       LEFT JOIN weacon_users devbox_owner ON devbox_owner.sso_id = a.owner_sso_id
       LEFT JOIN weacon_task_chats main_chat ON main_chat.chat_id = ref.main_chat_id AND main_chat.task_id = task.task_id
       LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = COALESCE(main_chat.chat_id, chat.chat_id)
       LEFT JOIN weacon_users collaborator ON collaborator.sso_id = collaboration.source_owner_sso_id
       ${activations ? `LEFT JOIN weacon_local_chat_bindings native_binding ON native_binding.chat_id = chat.chat_id AND ref.source = 'local'
       LEFT JOIN weacon_local_agent_activations started ON started.chat_id = chat.chat_id AND started.binding_generation = native_binding.binding_generation
         AND started.state = 'attached' AND started.owner_sso_id = chat.owner_sso_id AND started.agent_config_id = ref.agent_config_id` : ''}
      WHERE ref.agent_config_id = ? AND ref.chat_deleted_at IS NULL AND (
        (ref.source = 'local' AND chat.chat_kind = 'local-chat' AND task.workspace_kind = 'local' AND ${localDiscovery.sql})
        OR (chat.chat_kind = 'agent-chat' AND (chat.owner_sso_id IN (${actorSlots})
          OR collaboration.source_owner_sso_id IN (${actorSlots})
          OR LOWER(chat_owner.email) = LOWER(NULLIF(viewer.email, ''))
          OR LOWER(devbox_owner.email) = LOWER(NULLIF(viewer.email, ''))
          OR LOWER(collaborator.email) = LOWER(NULLIF(viewer.email, ''))
          OR ${devboxAccess.sql}
          OR EXISTS (
            SELECT 1 FROM weacon_requirements requirement
            JOIN weacon_teams team ON team.id = requirement.team_id AND team.archived_at IS NULL
            JOIN weacon_team_members member ON member.team_id = requirement.team_id
            WHERE requirement.id = task.requirement_id AND requirement.deleted_at IS NULL
              AND member.user_id IN (${actorSlots})
          )))
      )
      ${activations ? `UNION ALL
      SELECT NULL AS chatId, NULL AS sessionId, NULL AS taskId, NULL AS taskName, pending.owner_sso_id AS ownerId,
             COALESCE(NULLIF(owner.name, ''), NULLIF(owner.username, ''), NULLIF(owner.email, ''), pending.owner_sso_id) AS ownerName,
             owner.avatar AS ownerAvatar, pending.provider, pending.agent_name AS title, NULL AS repos, NULL AS source,
             pending.activation_id AS activationId,
             CASE WHEN pending.expires_at <= CURRENT_TIMESTAMP(3) THEN 'failed' ELSE pending.state END AS registration,
             CASE WHEN pending.state = 'pending_native' AND pending.expires_at <= CURRENT_TIMESTAMP(3) THEN 'LOCAL_AGENT_HISTORY_UNAVAILABLE'
               ELSE pending.error_code END AS registrationCode, pending.created_at AS sortAt
        FROM weacon_local_agent_activations pending
        JOIN weacon_agents device ON device.agent_id = pending.agent_id AND device.owner_sso_id = pending.owner_sso_id
        JOIN weacon_devbox_keys active_key ON active_key.id = (
          SELECT recent.id FROM weacon_devbox_keys recent WHERE recent.agent_id = device.agent_id AND recent.consumed_at IS NOT NULL
            ORDER BY recent.consumed_at DESC, recent.id DESC LIMIT 1
        ) AND active_key.owner_sso_id = pending.owner_sso_id
          AND CAST(SHA2(JSON_ARRAY(active_key.key_value), 256) AS BINARY) = CAST(pending.binding_generation AS BINARY)
        LEFT JOIN weacon_users owner ON owner.sso_id = pending.owner_sso_id
       WHERE pending.owner_sso_id = ? AND pending.agent_config_id = ? AND pending.chat_id IS NULL
         AND pending.state IN ('pending_native', 'failed')
         AND NOT EXISTS (
           SELECT 1 FROM weacon_local_chat_bindings native_binding
           JOIN weacon_local_task_bindings native_branch ON native_branch.task_id = native_binding.task_id
           WHERE native_binding.session_key = pending.session_key
             AND (native_binding.hidden_at IS NOT NULL OR native_branch.hidden_at IS NOT NULL)
         )` : ''}
      ORDER BY sortAt DESC, chatId DESC, activationId DESC`,
    [actor.ssoId, configId, ...localDiscovery.params, ...actorIds, ...actorIds, ...devboxAccess.params, ...actorIds,
      ...(activations ? [actor.ssoId, configId] : [])],
  );
  return rows.flatMap(({ repos, activationId, registration, registrationCode, sortAt: _sortAt, chatId, source, ...chat }): AgentConfigConversationItem[] => {
    if (!chatId) return activationId && registration ? [{ chatId: null, activationId, registration, registrationCode,
      ownerId: chat.ownerId, ownerName: chat.ownerName, ownerAvatar: chat.ownerAvatar, provider: chat.provider, title: chat.title ?? '本地 Agent' }] : [];
    const taskRepos: TaskRepoSpec[] | null = typeof repos === 'string' ? JSON.parse(repos) : repos;
    return [{ ...chat, chatId, repos: taskRepos?.map((repo) => repo.name) ?? [],
      ...(source ? { source } : {}), ...(activationId ? { activationId } : {}) }];
  });
}
