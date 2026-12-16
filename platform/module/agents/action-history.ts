import 'server-only';
import {
  queryWeaconRows as query,
  queryOneWeaconRow as queryOne,
} from '../rds';
import type { SessionIdentity } from '../auth';
import { ensureActionQuerySchema, ensureReliabilitySchema } from '../rds/schema';
import { dispatchAction } from './registry';
import { requireDevboxUse } from './access';

export interface ActionRunRow {
  action_id: string;
  agent_id: string | null;
  hostname: string | null;
  action_type: string | null;
  status: string;
  events: number;
  started_at: string;
  updated_at: string;
}

export interface ActionEventRow {
  id: number;
  type: string;
  payload: unknown;
  created_at: string;
}

/** List lifecycle indexes; callback aggregation remains read-only migration compatibility. */
export async function listActionRuns(
  identity: SessionIdentity,
  agentId: string,
  limit = 100,
): Promise<ActionRunRow[]> {
  const lim = Math.min(1000, Math.max(1, Math.trunc(limit) || 100));
  await ensureActionQuerySchema();
  await requireDevboxUse(agentId, identity);
  // A dispatch outside this window can only enter the results via a newer
  // callback. Keep the tie-breaker identical in the window and final list.
  // For legacy callbacks with missing or mismatched agent IDs, only inspect the
  // timestamp range that can promote a dispatch, then check the dispatch owner.
  const recentDispatches = `
    SELECT d.action_id, d.updated_at
      FROM weacon_action_dispatches d FORCE INDEX (idx_action_dispatch_history)
     WHERE d.agent_id = ? AND d.action_type <> 'file-search'
     ORDER BY d.updated_at DESC, d.action_id DESC LIMIT ${lim}`;
  return query<ActionRunRow>(
    `SELECT counts.action_id, COALESCE(d.agent_id, latest.agent_id) AS agent_id, a.hostname,
            COALESCE(d.action_type, latest.action_type) AS action_type,
            COALESCE(latest.type, d.status) AS status, counts.events,
            COALESCE(d.created_at, counts.started_at) AS started_at,
            COALESCE(GREATEST(d.updated_at, counts.last_callback_at), d.updated_at, counts.last_callback_at) AS updated_at
       FROM (
         SELECT ids.action_id, COUNT(c.id) AS events, MAX(c.id) AS latest_id,
                MIN(c.created_at) AS started_at, MAX(c.created_at) AS last_callback_at
           FROM (
             SELECT recent.action_id FROM (${recentDispatches}) recent
             UNION DISTINCT
             SELECT scoped.action_id
               FROM weacon_callbacks scoped FORCE INDEX (idx_callbacks_agent)
              WHERE scoped.agent_id = ? AND scoped.action_id IS NOT NULL
             UNION DISTINCT
             SELECT legacy.action_id
               FROM weacon_callbacks legacy FORCE INDEX (idx_callbacks_created)
               STRAIGHT_JOIN weacon_action_dispatches owner ON owner.action_id = legacy.action_id
              WHERE legacy.created_at >= (
                      SELECT MIN(boundary.updated_at) FROM (${recentDispatches}) boundary
                      HAVING COUNT(*) = ${lim}
                    )
                AND owner.agent_id = ? AND owner.action_type <> 'file-search'
                AND NOT (legacy.agent_id <=> owner.agent_id) AND legacy.created_at > owner.updated_at
           ) ids
           LEFT JOIN weacon_callbacks c FORCE INDEX (idx_callbacks_action) ON c.action_id = ids.action_id
          GROUP BY ids.action_id
       ) counts
       LEFT JOIN weacon_action_dispatches d ON d.action_id = counts.action_id
       LEFT JOIN weacon_callbacks latest ON latest.id = counts.latest_id
       JOIN weacon_agents a ON a.agent_id = ?
      WHERE (d.agent_id = a.agent_id AND d.action_type <> 'file-search')
         OR (d.action_id IS NULL AND latest.agent_id = a.agent_id)
      ORDER BY updated_at DESC, counts.action_id DESC LIMIT ${lim}`,
    [agentId, agentId, agentId, agentId, agentId],
  );
}

/** Read the DevBox-local timeline, with old DB rows as rollout/offline fallback. */
export async function getActionRun(identity: SessionIdentity, actionId: string): Promise<ActionEventRow[]> {
  await ensureReliabilitySchema();
  const action = await queryOne<{ agent_id: string }>(
    `SELECT agent_id FROM weacon_action_dispatches WHERE action_id = ?
     UNION ALL
     SELECT agent_id FROM weacon_callbacks WHERE action_id = ?
     LIMIT 1`,
    [actionId, actionId],
  );
  if (!action) return [];
  await requireDevboxUse(action.agent_id, identity);
  const dispatch = await queryOne<{
    agent_id: string;
    action_type: string;
    status: string;
    response_body: unknown;
    error: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT d.agent_id, d.action_type, d.status, d.response_body, d.error, d.created_at, d.updated_at
       FROM weacon_action_dispatches d
      WHERE d.action_id = ? AND d.agent_id = ?`,
    [actionId, action.agent_id],
  );
  if (dispatch) {
    const history = await dispatchAction(
      dispatch.agent_id,
      { type: 'action-history', payload: { actionId } },
      { timeoutMs: 8_000 },
    );
    const body = (history.body ?? {}) as { ok?: boolean; result?: { events?: ActionEventRow[] } };
    if (history.ok && body.ok && Array.isArray(body.result?.events) && body.result.events.length > 0) {
      // The stopped Agent can only log acceptance. Restart's terminal outcome
      // is confirmed by Platform after a new instance is reachable.
      if (dispatch.action_type === 'restart-agent' && ['done', 'failed', 'unknown'].includes(dispatch.status)) {
        return [...body.result.events, { id: 0, type: dispatch.status, payload: dispatch.response_body ?? { error: dispatch.error }, created_at: dispatch.updated_at }];
      }
      return body.result.events;
    }
  }
  // Compatibility fallback for old agents and offline DevBoxes.
  const events = await query<ActionEventRow>(
    `SELECT c.id, c.type, c.payload, c.created_at
       FROM weacon_callbacks c
      WHERE c.action_id = ? AND c.agent_id = ?
      ORDER BY c.id ASC`,
    [actionId, action.agent_id],
  );
  if (events.length > 0) return events;
  return dispatch
    ? [{
        id: 0,
        type: dispatch.status,
        payload: dispatch.response_body ?? (dispatch.error ? { error: dispatch.error } : null),
        created_at: dispatch.created_at,
      }]
    : [];
}
