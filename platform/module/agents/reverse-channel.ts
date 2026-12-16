import 'server-only';
import { executeWeacon as execute, queryWeaconRows as query, queryOneWeaconRow as queryOne } from '../rds';
import type { AgentRow, DispatchResult } from './registry';
import { isTransientSessionResult, releaseSessionChunk, sessionChunkRetention } from './session-chunk-retention';

export interface ReverseActionRow {
  delivery_seq: number;
  action_id: string;
  action_type: string;
  request_payload: unknown;
  status: string;
  expires_at: string;
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export async function dispatchReverseAction(
  agent: AgentRow,
  action: { type: string; payload?: unknown },
  opts: { actionId: string; timeoutMs?: number; persist: boolean },
): Promise<DispatchResult> {
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const connected = agent.connection_status === 'connected' && (agent.channel_age_seconds ?? Infinity) <= 5 * 60;
  if (!connected) {
    await failDispatch(opts.actionId, opts.persist, 503, 'local device offline: reverse channel is not connected');
    return { ok: false, status: 503, body: { error: 'local device offline: reverse channel is not connected' }, actionId: opts.actionId, notDispatched: true };
  }
  let encodedPayload: string | null;
  try { encodedPayload = action.payload == null ? null : JSON.stringify(action.payload); }
  catch (error) { return { ok: false, status: 400, body: { error: String(error) }, actionId: opts.actionId, notDispatched: true }; }
  await execute(
    `INSERT IGNORE INTO weacon_reverse_actions
       (action_id, agent_id, action_type, request_payload, expires_at)
     VALUES (?, ?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? SECOND))`,
    [opts.actionId, agent.agent_id, action.type, encodedPayload, Math.max(10, Math.ceil(timeoutMs / 1000) + 10)],
  );
  const deadline = Date.now() + timeoutMs;
  const transientChunk = isTransientSessionResult(action);
  try {
    while (Date.now() < deadline) {
      const row = await queryOne<{ status: string; response_status: number | null; response_body: unknown; error: string | null }>(
        'SELECT status, response_status, response_body, error FROM weacon_reverse_actions WHERE action_id = ?',
        [opts.actionId],
      );
      if (row?.status === 'completed' || row?.status === 'failed') {
        const status = row.response_status ?? (row.status === 'completed' ? 200 : 400);
        return { ok: row.status === 'completed', status, body: jsonValue(row.response_body) ?? { error: row.error }, actionId: opts.actionId };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await failDispatch(opts.actionId, opts.persist, 504, 'local device did not return an action result before timeout');
    return { ok: false, status: 504, body: { error: 'local device did not return an action result before timeout' }, actionId: opts.actionId };
  } finally {
    if (transientChunk) await releaseSessionChunk('sse', opts.actionId);
  }
}

async function failDispatch(actionId: string, persist: boolean, status: number, error: string): Promise<void> {
  if (!persist) return;
  await execute(
    `UPDATE weacon_action_dispatches SET status = 'failed', response_status = ?, response_body = ?, error = ? WHERE action_id = ?`,
    [status, JSON.stringify({ error }), error, actionId],
  );
}

export async function pendingReverseActions(agentId: string, after: number): Promise<ReverseActionRow[]> {
  return query<ReverseActionRow>(
    `SELECT delivery_seq, action_id, action_type, request_payload, status, expires_at
       FROM weacon_reverse_actions
      WHERE agent_id = ? AND delivery_seq > ? AND status IN ('queued','delivered') AND expires_at > CURRENT_TIMESTAMP(3)
      ORDER BY delivery_seq LIMIT 20`,
    [agentId, after],
  );
}

export async function markDelivered(agentId: string, deliverySeq: number): Promise<void> {
  await execute(
    `UPDATE weacon_reverse_actions SET status = IF(status = 'queued', 'delivered', status), delivered_at = CURRENT_TIMESTAMP(3), attempt_count = attempt_count + 1
      WHERE agent_id = ? AND delivery_seq = ? AND status IN ('queued','delivered')`,
    [agentId, deliverySeq],
  );
}

export async function recordReverseEvent(input: { agentId: string; actionId: string; deliverySeq: number; type: 'accepted' | 'result'; status?: number; body?: unknown }): Promise<boolean> {
  if (input.type === 'accepted') {
    const result = await execute(
      `UPDATE weacon_reverse_actions SET status = IF(status IN ('queued','delivered'), 'accepted', status), accepted_at = CURRENT_TIMESTAMP(3)
        WHERE agent_id = ? AND action_id = ? AND delivery_seq = ?`,
      [input.agentId, input.actionId, input.deliverySeq],
    );
    return result.affectedRows > 0;
  }
  const chunk = await sessionChunkRetention.record('sse', input);
  if (chunk !== null) return chunk;
  const ok = (input.status ?? 500) >= 200 && (input.status ?? 500) < 300;
  const result = await execute(
    `UPDATE weacon_reverse_actions SET status = ?, response_status = ?, response_body = ?, error = ?
      WHERE agent_id = ? AND action_id = ? AND delivery_seq = ?`,
    [ok ? 'completed' : 'failed', input.status ?? 500, input.body == null ? null : JSON.stringify(input.body), ok ? null : 'agent action failed', input.agentId, input.actionId, input.deliverySeq],
  );
  await execute(
    `UPDATE weacon_action_dispatches SET status = ?, response_status = ?, response_body = ?, error = ? WHERE action_id = ? AND action_type <> 'restart-agent'`,
    [ok ? 'accepted' : 'failed', input.status ?? 500, input.body == null ? null : JSON.stringify(input.body), ok ? null : 'agent action failed', input.actionId],
  );
  return result.affectedRows > 0;
}

export async function setReverseConnection(agentId: string, connected: boolean): Promise<void> {
  await execute(
    connected
      ? `UPDATE weacon_agents SET connection_status = 'connected', last_connected_at = CURRENT_TIMESTAMP(3), last_report_at = CURRENT_TIMESTAMP WHERE agent_id = ? AND device_type = 'local'`
      : `UPDATE weacon_agents SET connection_status = 'disconnected', last_disconnected_at = CURRENT_TIMESTAMP(3) WHERE agent_id = ? AND device_type = 'local'`,
    [agentId],
  );
}
