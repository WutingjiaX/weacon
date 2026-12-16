/** SQL predicates for discoverable objects, deliberately excluding URL capabilities. */
export { buildLocalChatDiscovery } from '../local-chats/discovery-policy.mjs';
function actorList(actorIds) {
  return [...new Set(actorIds.map((id) => id.trim()).filter(Boolean))];
}

export function buildDevboxSearchVisibility(actorIds) {
  const ids = actorList(actorIds);
  if (!ids.length) return { sql: '0 = 1', params: [] };
  const placeholders = ids.map(() => '?').join(',');
  return {
    sql: `(agent.owner_sso_id IN (${placeholders}) OR EXISTS (
      SELECT 1 FROM weacon_devbox_team_shares search_share
      JOIN weacon_teams search_team ON search_team.id = search_share.team_id AND search_team.archived_at IS NULL
      LEFT JOIN weacon_team_members search_member ON search_member.team_id = search_team.id
      WHERE search_share.agent_id = agent.agent_id AND (
        search_team.created_by IN (${placeholders}) OR (
          search_member.user_id IN (${placeholders}) AND search_member.role IN ('admin', 'member')
        )
      )
    ))`,
    params: [...ids, ...ids, ...ids],
  };
}

export function buildRequirementSearchVisibility(actorIds) {
  const ids = actorList(actorIds);
  if (!ids.length) return { sql: '0 = 1', params: [] };
  return {
    sql: `(requirement.deleted_at IS NULL AND team.archived_at IS NULL AND EXISTS (
      SELECT 1 FROM weacon_team_members search_requirement_member
      WHERE search_requirement_member.team_id = team.id
        AND search_requirement_member.user_id IN (${ids.map(() => '?').join(',')})
    ))`,
    params: ids,
  };
}

/** Caller joins chat/task/agent/requirement/team/collaboration under these exact aliases. */
export function buildChatSearchVisibility(actorIds) {
  const ids = actorList(actorIds);
  if (!ids.length) return { sql: '0 = 1', params: [] };
  const placeholders = ids.map(() => '?').join(',');
  const devbox = buildDevboxSearchVisibility(ids);
  const requirement = buildRequirementSearchVisibility(ids);
  return {
    sql: `(chat.chat_kind <> 'temporary-chat' AND (chat.owner_sso_id IN (${placeholders}) OR ${devbox.sql}
      OR collaboration.source_owner_sso_id IN (${placeholders})
      OR collaboration.target_owner_sso_id IN (${placeholders}) OR ${requirement.sql}))`,
    params: [...ids, ...devbox.params, ...ids, ...ids, ...requirement.params],
  };
}

export function buildTaskSearchVisibility(actorIds) {
  const ids = actorList(actorIds);
  if (!ids.length) return { sql: '0 = 1', params: [] };
  const devbox = buildDevboxSearchVisibility(ids);
  const requirement = buildRequirementSearchVisibility(ids);
  return {
    sql: `(task.owner_sso_id IN (${ids.map(() => '?').join(',')}) OR ${devbox.sql} OR ${requirement.sql})`,
    params: [...ids, ...devbox.params, ...requirement.params],
  };
}
