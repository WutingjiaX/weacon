import 'server-only';
import { executeWeacon as execute, queryWeaconRows as query, queryOneWeaconRow as queryOne, type WeaconTransaction } from '../rds';
import type { DispatchResult } from './registry';
import { ensureAgentRuntimeSnapshotSchema, ensureAgentWsSchema } from '../rds/schema';
import { isTransientSessionResult, releaseSessionChunk, sessionChunkRetention } from './session-chunk-retention';
import type { DeviceType } from '../devbox/keys';

export const WS_PROTOCOL_VERSION = 1;
const WS_LEASE_SECONDS = 45;

interface WsActionRow {
  delivery_seq: number;
  action_id: string;
  action_type: string;
  request_payload: unknown;
  expires_at: string;
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export async function registerWsAgent(input: {
  agentId: string;
  ownerSsoId: string;
  deviceType?: DeviceType;
  instanceId: string;
  hostname?: string;
  version?: string;
  ip?: string;
}, tx?: WeaconTransaction): Promise<void> {
  await ensureAgentWsSchema();
  await ensureAgentRuntimeSnapshotSchema();
  const write = tx ? tx.execute.bind(tx) : execute;
  await write(
    `INSERT INTO weacon_agents
       (agent_id, ip, port, hostname, version, instance_id, active_chats, device_type,
        transport_mode, protocol_version, owner_sso_id, status, last_report_at)
     VALUES (?, ?, 1, ?, ?, ?, JSON_ARRAY(), ?, 'reverse-ws', ?, ?, 'online', CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE hostname = VALUES(hostname), version = VALUES(version),
       runtime_report_at = IF(NOT (instance_id <=> VALUES(instance_id)) OR transport_mode <> 'reverse-ws', NULL, runtime_report_at),
       instance_id = VALUES(instance_id), device_type = VALUES(device_type), transport_mode = 'reverse-ws',
       protocol_version = VALUES(protocol_version), owner_sso_id = VALUES(owner_sso_id),
       status = 'online', last_report_at = CURRENT_TIMESTAMP`,
    [input.agentId, input.ip || '127.0.0.1', input.hostname ?? null, input.version ?? null,
      input.instanceId, input.deviceType ?? 'devbox', WS_PROTOCOL_VERSION, input.ownerSsoId],
  );
}

export async function connectWsAgent(input: {
  agentId: string;
  connectionId: string;
  instanceId: string;
  gatewayNodeId: string;
}): Promise<void> {
  await ensureAgentWsSchema();
  await execute(
    `INSERT INTO weacon_ws_connections
       (agent_id, connection_id, instance_id, gateway_node_id, protocol_version, status)
     VALUES (?, ?, ?, ?, ?, 'connected')
     ON DUPLICATE KEY UPDATE connection_id = VALUES(connection_id), instance_id = VALUES(instance_id),
       gateway_node_id = VALUES(gateway_node_id), protocol_version = VALUES(protocol_version),
       status = 'connected', connected_at = CURRENT_TIMESTAMP(3),
       last_heartbeat_at = CURRENT_TIMESTAMP(3), disconnected_at = NULL, disconnect_reason = NULL`,
    [input.agentId, input.connectionId, input.instanceId, input.gatewayNodeId, WS_PROTOCOL_VERSION],
  );
}

export async function heartbeatWsAgent(agentId: string, connectionId: string): Promise<boolean> {
  await ensureAgentWsSchema();
  const result = await execute(
    `UPDATE weacon_ws_connections SET last_heartbeat_at = CURRENT_TIMESTAMP(3)
      WHERE agent_id = ? AND connection_id = ? AND status = 'connected'`,
    [agentId, connectionId],
  );
  if (result.affectedRows > 0) {
    await execute(
      `UPDATE weacon_agents SET status = 'online', last_report_at = CURRENT_TIMESTAMP
        WHERE agent_id = ? AND transport_mode = 'reverse-ws'`,
      [agentId],
    );
  }
  return result.affectedRows > 0;
}

/** Only a complete, fenced Agent report may renew the runtime snapshot. */
export async function reportWsAgent(agentId: string, connectionId: string, snapshot: {
  activeChatIds: string[]; ip: string; port: number; instanceStartedAt: string;
}): Promise<boolean> {
  if (!Array.isArray(snapshot.activeChatIds)
    || !snapshot.activeChatIds.every((id) => typeof id === 'string' && id.trim().length > 0)
    || typeof snapshot.ip !== 'string' || !snapshot.ip.trim()
    || !Number.isInteger(snapshot.port) || snapshot.port < 1 || snapshot.port > 65535
    || typeof snapshot.instanceStartedAt !== 'string' || !Number.isFinite(Date.parse(snapshot.instanceStartedAt))) {
    throw new Error('invalid WS runtime snapshot');
  }
  await ensureAgentRuntimeSnapshotSchema();
  await ensureAgentWsSchema();
  const result = await execute(
    `UPDATE weacon_agents a JOIN weacon_ws_connections c ON c.agent_id = a.agent_id
       SET a.active_chats = ?, a.runtime_report_at = CURRENT_TIMESTAMP(3),
           a.ip = ?, a.port = ?, a.instance_started_at = ?,
           a.status = 'online', a.last_report_at = CURRENT_TIMESTAMP
     WHERE a.agent_id = ? AND a.transport_mode = 'reverse-ws'
       AND a.instance_id = c.instance_id AND c.connection_id = ? AND c.status = 'connected'
       AND c.last_heartbeat_at > DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ${WS_LEASE_SECONDS} SECOND)`,
    [JSON.stringify([...new Set(snapshot.activeChatIds)]), snapshot.ip, snapshot.port,
      new Date(snapshot.instanceStartedAt), agentId, connectionId],
  );
  return result.affectedRows > 0;
}

export async function disconnectWsAgent(agentId: string, connectionId: string, reason?: string): Promise<void> {
  await ensureAgentWsSchema();
  await execute(
    `UPDATE weacon_ws_connections SET status = 'disconnected', disconnected_at = CURRENT_TIMESTAMP(3),
       disconnect_reason = ? WHERE agent_id = ? AND connection_id = ?`,
    [reason?.slice(0, 255) ?? null, agentId, connectionId],
  );
}

export async function pullWsActions(agentId: string, connectionId: string): Promise<WsActionRow[]> {
  await ensureAgentWsSchema();
  const connection = await queryOne<{ connection_id: string }>(
    `SELECT connection_id FROM weacon_ws_connections WHERE agent_id = ? AND connection_id = ?
       AND status = 'connected' AND last_heartbeat_at > DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ${WS_LEASE_SECONDS} SECOND)`,
    [agentId, connectionId],
  );
  if (!connection) throw new Error('WS connection was superseded');
  const rows = await query<WsActionRow>(
    `SELECT delivery_seq, action_id, action_type, request_payload, expires_at
       FROM weacon_ws_actions
      WHERE agent_id = ? AND status IN ('queued','delivered') AND expires_at > CURRENT_TIMESTAMP(3)
        AND (delivered_at IS NULL OR delivered_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 2 SECOND))
      ORDER BY delivery_seq LIMIT 16`,
    [agentId],
  );
  for (const row of rows) {
    await execute(
      `UPDATE weacon_ws_actions SET status = IF(status = 'queued', 'delivered', status),
         delivered_at = CURRENT_TIMESTAMP(3), delivery_attempts = delivery_attempts + 1
        WHERE agent_id = ? AND action_id = ? AND status IN ('queued','delivered')`,
      [agentId, row.action_id],
    );
  }
  return rows.map((row) => ({ ...row, request_payload: jsonValue(row.request_payload) }));
}

export async function recordWsActionEvent(input: {
  agentId: string;
  connectionId: string;
  actionId: string;
  deliverySeq: number;
  type: 'accepted' | 'running' | 'result';
  status?: number;
  body?: unknown;
}): Promise<boolean> {
  await ensureAgentWsSchema();
  if (!(await heartbeatWsAgent(input.agentId, input.connectionId))) return false;
  if (input.type === 'result') {
    const chunk = await sessionChunkRetention.record('ws', input);
    if (chunk !== null) return chunk;
  }
  const existing = await queryOne<{ status: string; response_status?: number; response_body?: unknown; error?: string | null }>(
    'SELECT status, response_status, response_body, error FROM weacon_ws_actions WHERE agent_id = ? AND action_id = ? AND delivery_seq = ?',
    [input.agentId, input.actionId, input.deliverySeq],
  );
  if (!existing) return false;
  // Retries and late acknowledgements must never regress a terminal lifecycle.
  if (['completed', 'failed', 'expired'].includes(existing.status)) {
    // Queue persistence can succeed just before lifecycle persistence fails.
    // Reconcile from the stored result on retry, never from a late peer body.
    if (input.type === 'result' && existing.status !== 'expired' && typeof existing.response_status === 'number') {
      await execute(
        `UPDATE weacon_action_dispatches SET status = ?, response_status = ?, response_body = ?, error = ?
          WHERE action_id = ? AND action_type <> 'restart-agent' AND status IN ('dispatching','unknown')`,
        [existing.status === 'completed' ? 'accepted' : 'failed', existing.response_status,
          existing.response_body == null ? null : JSON.stringify(jsonValue(existing.response_body)), existing.error ?? null, input.actionId],
      );
    }
    return true;
  }
  if (input.type === 'accepted' || input.type === 'running') {
    const state = input.type === 'accepted' ? 'accepted' : 'running';
    const timestamp = input.type === 'accepted' ? 'accepted_at' : 'started_at';
    const allowedStates = input.type === 'accepted'
      ? "('queued','delivered','accepted')"
      : "('accepted','running')";
    await execute(
      `UPDATE weacon_ws_actions SET status = ?, ${timestamp} = CURRENT_TIMESTAMP(3)
        WHERE agent_id = ? AND action_id = ? AND delivery_seq = ?
          AND status IN ${allowedStates}`,
      [state, input.agentId, input.actionId, input.deliverySeq],
    );
    return true;
  }
  const ok = (input.status ?? 500) >= 200 && (input.status ?? 500) < 300;
  const body = input.body == null ? null : JSON.stringify(input.body);
  const result = await execute(
    `UPDATE weacon_ws_actions SET status = ?, response_status = ?, response_body = ?, error = ?,
       completed_at = CURRENT_TIMESTAMP(3)
      WHERE agent_id = ? AND action_id = ? AND delivery_seq = ?
        AND status IN ('delivered','accepted','running')`,
    [ok ? 'completed' : 'failed', input.status ?? 500, body, ok ? null : 'agent action failed',
      input.agentId, input.actionId, input.deliverySeq],
  );
  await execute(
    `UPDATE weacon_action_dispatches SET status = IF(status IN ('dispatching','unknown'), ?, status), response_status = ?, response_body = ?, error = ?
      WHERE action_id = ? AND action_type <> 'restart-agent'`,
    [ok ? 'accepted' : 'failed', input.status ?? 500, body, ok ? null : 'agent action failed', input.actionId],
  );
  return result.affectedRows > 0;
}

export async function recordWsCallbackEvent(input: {
  eventId: string;
  agentId: string;
  actionId?: string;
  eventType: string;
  payload?: unknown;
}): Promise<void> {
  await ensureAgentWsSchema();
  await execute(
    `INSERT INTO weacon_ws_events (event_id, agent_id, action_id, event_type, event_payload, processed_at)
     VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3))
     ON DUPLICATE KEY UPDATE processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP(3))`,
    [input.eventId, input.agentId, input.actionId ?? null, input.eventType,
      input.payload == null ? null : JSON.stringify(input.payload)],
  );
}

export async function dispatchWsAction(
  agentId: string,
  action: { type: string; payload?: unknown },
  opts: { actionId: string; timeoutMs?: number; persist: boolean },
): Promise<DispatchResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let connection: { connection_id: string } | null;
  let encodedPayload: string | null;
  try {
    await ensureAgentWsSchema();
    connection = await queryOne<{ connection_id: string }>(
      `SELECT connection_id FROM weacon_ws_connections WHERE agent_id = ? AND status = 'connected'
         AND last_heartbeat_at > DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ${WS_LEASE_SECONDS} SECOND)`,
      [agentId],
    );
    encodedPayload = action.payload == null ? null : JSON.stringify(action.payload);
  } catch (error) { return failWsDispatch(opts.actionId, opts.persist, 503, String(error), true); }
  if (!connection) return failWsDispatch(opts.actionId, opts.persist, 503, 'WS agent is not connected', true);
  try {
    await execute(
      `INSERT IGNORE INTO weacon_ws_actions
         (action_id, agent_id, action_type, request_payload, expires_at)
       VALUES (?, ?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? SECOND))`,
      [opts.actionId, agentId, action.type, encodedPayload,
        Math.max(10, Math.ceil(timeoutMs / 1000) + 10)],
    );
  } catch (error) {
    return failWsDispatch(opts.actionId, opts.persist, 504, `WS enqueue outcome is unknown: ${String(error)}`);
  }
  const deadline = Date.now() + timeoutMs;
  const transientChunk = isTransientSessionResult(action);
  try {
    while (Date.now() < deadline) {
      const row = await queryOne<{ status: string; response_status: number | null; response_body: unknown; error: string | null }>(
        'SELECT status, response_status, response_body, error FROM weacon_ws_actions WHERE action_id = ? AND agent_id = ?',
        [opts.actionId, agentId],
      );
      if (row?.status === 'completed' || row?.status === 'failed') {
        const status = row.response_status ?? (row.status === 'completed' ? 200 : 400);
        return { ok: row.status === 'completed', status, body: jsonValue(row.response_body) ?? { error: row.error }, actionId: opts.actionId };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Acceptance is not an ActionResult. Preserve the direct HTTP contract for
    // files, terminal tickets, history and every other synchronous caller.
    return failWsDispatch(opts.actionId, opts.persist, 504, 'WS action response timed out; execution outcome is unknown');
  } catch (error) {
    return failWsDispatch(opts.actionId, opts.persist, 504, `WS response unavailable; execution outcome is unknown: ${String(error)}`);
  } finally {
    if (transientChunk) await releaseSessionChunk('ws', opts.actionId);
  }
}

async function failWsDispatch(actionId: string, persist: boolean, status: number, error: string, notDispatched = false): Promise<DispatchResult> {
  if (persist) await execute(
    `UPDATE weacon_action_dispatches SET status = IF(status = 'dispatching', ?, status), response_status = ?, response_body = ?, error = ?
      WHERE action_id = ?`,
    [notDispatched ? 'failed' : 'unknown', status, JSON.stringify({ error }), error, actionId],
  ).catch((failure: unknown) => console.warn('[weacon-ws] lifecycle update failed:', String(failure)));
  return { ok: false, status, body: { error }, actionId, ...(notDispatched ? { notDispatched: true as const } : {}) };
}
