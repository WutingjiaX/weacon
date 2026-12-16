import {
  buildChatSearchVisibility,
  buildDevboxSearchVisibility,
  buildRequirementSearchVisibility,
  buildTaskSearchVisibility,
  buildLocalChatDiscovery,
} from './visibility.mjs';

export type MetadataType = 'task' | 'chat' | 'schedule' | 'requirement';

export const SEARCH_JOINS = `FROM weacon_tasks task
  LEFT JOIN weacon_agents agent ON agent.agent_id = task.agent_id
  LEFT JOIN weacon_requirements requirement ON requirement.id = task.requirement_id
  LEFT JOIN weacon_teams team ON team.id = requirement.team_id`;

export function escapeSearchLike(value: string): string {
  return value.replace(/[!%_]/g, (character) => `!${character}`);
}

function matching(fields: string[]): string {
  return fields.map((field) => `LOWER(COALESCE(${field}, '')) LIKE ? ESCAPE '!'`).join(' OR ');
}

/** Every predicate authorizes before LIMIT; all query text remains bound data. */
export function metadataQuery(type: MetadataType, actorIds: string[], query: string, limit: number, taskId?: string, localSchemaReady = false) {
  const ids = [...new Set(actorIds.map((id) => id.trim()).filter(Boolean))];
  if (!ids.length) return null;
  const literal = query.toLocaleLowerCase();
  const contains = `%${escapeSearchLike(literal)}%`;
  const prefix = `${escapeSearchLike(literal)}%`;
  let from: string;
  let acl: { sql: string; params: string[] };
  let projection: string;
  let fields: string[];
  let title: string;
  let id: string;
  let updated: string;
  let extra = '';
  const projectedParams: string[] = [];
  const fromParams: string[] = [];
  const extraParams: string[] = [];
  let matchingParams: string[] | undefined;
  const requirementAccess = buildRequirementSearchVisibility(ids);
  const safeTeam = `CASE WHEN ${requirementAccess.sql} THEN requirement.team_id ELSE NULL END AS team_id`;
  if (type === 'task') {
    from = SEARCH_JOINS;
    acl = buildTaskSearchVisibility(ids);
    projection = `task.task_id AS id, task.name AS title, task.description AS snippet,
      task.agent_id, task.archived_at, task.workspace_kind, task.requirement_id, task.branch_name, CAST(task.repos AS CHAR) AS repos,
      ${safeTeam}, task.updated_at, team.name AS team_name,
      ${buildDevboxSearchVisibility(ids).sql} AS can_use_devbox`;
    projectedParams.push(...requirementAccess.params, ...buildDevboxSearchVisibility(ids).params);
    extra = " AND task.workspace_kind = 'task'";
    fields = ['task.name', 'task.description', 'task.task_id', 'task.branch_name', 'CAST(task.repos AS CHAR)'];
    title = 'task.name'; id = 'task.task_id'; updated = 'task.updated_at';
  } else if (type === 'chat') {
    const discovery = buildLocalChatDiscovery(ids, localSchemaReady);
    let chatSource = 'weacon_task_chats chat';
    if (taskId) {
      // Drive each path from its own index and deduplicate before applying Chat permissions and LIMIT.
      chatSource = `(
        SELECT chat_id FROM weacon_task_chats WHERE task_id = ?
        UNION
        SELECT chat_id FROM weacon_chat_collaborations
        WHERE source_owner_sso_id IN (${ids.map(() => '?').join(',')}) AND source_task_id = ?
      ) task_chat_candidates
      JOIN weacon_task_chats chat ON chat.chat_id = task_chat_candidates.chat_id`;
      fromParams.push(taskId, ...ids, taskId);
    }
    from = `FROM ${chatSource}
      JOIN weacon_tasks task ON task.task_id = chat.task_id
      LEFT JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      LEFT JOIN weacon_requirements requirement ON requirement.id = task.requirement_id
      LEFT JOIN weacon_teams team ON team.id = requirement.team_id
      LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = chat.chat_id`;
    acl = buildChatSearchVisibility(ids);
    projection = `chat.chat_id AS id, chat.title, task.name AS task_name, task.task_id,
      task.agent_id, task.workspace_kind, task.requirement_id, ${safeTeam},
      collaboration.source_task_id, collaboration.source_owner_sso_id, chat.updated_at`;
    projectedParams.push(...requirementAccess.params);
    extra = ` AND ${discovery.sql}`;
    extraParams.push(...discovery.params);
    fields = ['chat.title', 'chat.chat_id'];
    title = 'chat.title'; id = 'chat.chat_id'; updated = 'chat.updated_at';
  } else if (type === 'requirement') {
    from = `FROM weacon_requirements requirement JOIN weacon_teams team ON team.id = requirement.team_id
      LEFT JOIN weacon_requirement_sets requirement_set ON requirement_set.id = requirement.requirement_set_id
        AND requirement_set.team_id = requirement.team_id`;
    acl = buildRequirementSearchVisibility(ids);
    projection = `CAST(requirement.id AS CHAR) AS id, requirement.name AS title,
      requirement.description AS snippet, requirement.team_id, team.name AS team_name, requirement.updated_at`;
    fields = ['requirement.name', 'requirement.description', 'CAST(requirement.id AS CHAR)', 'requirement_set.name'];
    title = 'requirement.name'; id = 'CAST(requirement.id AS CHAR)'; updated = 'requirement.updated_at';
  } else {
    from = `FROM weacon_scheduled_tasks schedule
      LEFT JOIN weacon_tasks task ON task.task_id = schedule.task_id
      LEFT JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      LEFT JOIN weacon_requirements requirement ON requirement.id = COALESCE(schedule.requirement_id, task.requirement_id)
      LEFT JOIN weacon_teams team ON team.id = requirement.team_id`;
    acl = { sql: `schedule.owner_sso_id IN (${ids.map(() => '?').join(',')})`, params: ids };
    extra = ' AND schedule.deleted_at IS NULL';
    projection = `schedule.schedule_id AS id, schedule.name AS title, schedule.prompt AS snippet,
      schedule.updated_at`;
    fields = ['schedule.name', 'schedule.prompt', 'schedule.schedule_id'];
    const taskAccess = buildTaskSearchVisibility(ids);
    fields.push(`CASE WHEN ${taskAccess.sql} THEN task.name ELSE '' END`,
      `CASE WHEN ${requirementAccess.sql} THEN requirement.name ELSE '' END`);
    matchingParams = [contains, contains, contains, ...taskAccess.params, contains, ...requirementAccess.params, contains];
    title = 'schedule.name'; id = 'schedule.schedule_id'; updated = 'schedule.updated_at';
  }
  const bounded = Math.min(30, Math.max(1, Math.trunc(limit))) + 1;
  return {
    sql: `SELECT ${projection} ${from}
      WHERE ${acl.sql}${extra} AND (${matching(fields)})
      ORDER BY CASE WHEN LOWER(COALESCE(${title}, '')) = ? OR LOWER(${id}) = ? THEN 0
        WHEN LOWER(COALESCE(${title}, '')) LIKE ? ESCAPE '!' OR LOWER(${id}) LIKE ? ESCAPE '!' THEN 1 ELSE 2 END,
        ${updated} DESC, ${id} ASC LIMIT ${bounded}`,
    params: [
      ...projectedParams, ...fromParams, ...acl.params, ...extraParams,
      ...(matchingParams ?? fields.map(() => contains)), literal, literal, prefix, prefix,
    ],
  };
}
