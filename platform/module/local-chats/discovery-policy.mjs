/** Discovery remains personal. Ordinary local-folder links retain separate read authorization.
 * Chat and Task use the shared search aliases.
 * @param {string[]} actorIds @param {boolean} schemaReady
 * @param {'agent' | 'a'} agentAlias
 */
export function buildLocalChatDiscovery(actorIds, schemaReady, agentAlias = 'agent') {
  const ids = [...new Set(actorIds.filter(Boolean))];
  const managed = "(task.workspace_kind <> 'local' AND chat.chat_kind <> 'local-chat')";
  if (!schemaReady || !ids.length) return { sql: managed, params: [] };
  return {
    sql: `(${managed} OR (
      chat.chat_kind = 'local-chat' AND chat.owner_sso_id IN (${ids.map(() => '?').join(',')}) AND EXISTS (
        SELECT 1 FROM weacon_local_chat_bindings local_discovery
        LEFT JOIN weacon_local_task_bindings local_branch ON local_branch.task_id = local_discovery.task_id
        WHERE local_discovery.chat_id = chat.chat_id AND local_discovery.task_id = task.task_id
          AND local_discovery.owner_sso_id = chat.owner_sso_id
          AND local_discovery.agent_id = task.agent_id AND local_discovery.owner_sso_id = ${agentAlias}.owner_sso_id
          AND local_discovery.provider = chat.provider AND local_discovery.native_session_id = chat.session_id
          AND local_discovery.hidden_at IS NULL
          AND ((task.workspace_kind = 'local' AND local_branch.folder_id IS NOT NULL AND local_branch.hidden_at IS NULL)
            OR (task.workspace_kind = 'task' AND task.owner_sso_id = chat.owner_sso_id
              AND CAST(local_discovery.binding_generation AS BINARY) = (
                SELECT CASE WHEN active.owner_sso_id = local_discovery.owner_sso_id
                  THEN CAST(SHA2(JSON_ARRAY(active.key_value), 256) AS BINARY) END
                FROM weacon_devbox_keys active
                WHERE active.agent_id = local_discovery.agent_id AND active.consumed_at IS NOT NULL
                ORDER BY active.consumed_at DESC, active.id DESC LIMIT 1)))
      )
    ))`, params: ids,
  };
}
