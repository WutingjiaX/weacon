import 'server-only';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction } from '../rds';

type Transport = 'sse' | 'ws';
const TABLES = { sse: 'weacon_reverse_actions', ws: 'weacon_ws_actions' } as const;
const CLEANUP_INDEXES = { sse: 'idx_reverse_actions_cleanup', ws: 'idx_ws_actions_cleanup' } as const;
const PENDING = "('queued','delivered','accepted','running')";
const TRANSFER_CHUNK = "(action_type = 'chat-session-transfer' AND JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.operation')) IN ('download-read','export-read','upload-chunk'))";
const FILE_READ = "(action_type = 'file-read' OR (action_type = 'file-list' AND JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.operation')) = 'read'))";
const CHUNK = `(${TRANSFER_CHUNK} OR ${FILE_READ} OR action_type = 'chat-search')`;
// Keep upload operation/scope metadata so late results remain classified after
// consumption. Only the binary request field and search query need erasure.
const CLEAR_REQUEST = ", request_payload = CASE WHEN action_type = 'chat-search' THEN NULL ELSE JSON_REMOVE(request_payload, '$.dataBase64') END";

interface ChunkRow {
  status: string;
  unexpired: number | boolean;
}

interface ChunkResult {
  agentId: string;
  actionId: string;
  deliverySeq: number;
  status?: number;
  body?: unknown;
}

export function isSessionDownloadChunk(action: { type: string; payload?: unknown }): boolean {
  return action.type === 'chat-session-transfer' && !!action.payload
    && typeof action.payload === 'object'
    && (action.payload as { operation?: unknown }).operation === 'download-read';
}

export function isTransientSessionResult(action: { type: string; payload?: unknown }): boolean {
  if (action.type === 'chat-search' || action.type === 'file-read') return true;
  if (action.type === 'file-list') return !!action.payload && typeof action.payload === 'object'
    && (action.payload as { operation?: unknown }).operation === 'read';
  if (action.type !== 'chat-session-transfer' || !action.payload || typeof action.payload !== 'object') return false;
  return ['download-read', 'export-read', 'upload-chunk'].includes(String((action.payload as { operation?: unknown }).operation));
}

/** The DB is a bounded-lifetime rendezvous, never an archive of session bytes. */
export function createSessionChunkRetention(
  execute: (sql: string, params: unknown[]) => Promise<unknown>,
  queryOne: (sql: string, params: unknown[]) => Promise<ChunkRow | null>,
  transaction: typeof withWeaconTransaction,
) {
  return {
    async record(transport: Transport, input: ChunkResult): Promise<boolean | null> {
      const table = TABLES[transport];
      const scope = [input.agentId, input.actionId, input.deliverySeq];
      // Classify using the authenticated queue row, not the supplied response.
      const row = await queryOne(
        `SELECT status, expires_at > CURRENT_TIMESTAMP(3) AS unexpired FROM ${table}
          WHERE agent_id = ? AND action_id = ? AND delivery_seq = ? AND ${CHUNK}`,
        scope,
      );
      if (!row) return null; // Other action results retain their existing semantics.
      if (!row.unexpired) {
        await execute(
          `UPDATE ${table} SET response_body = NULL${CLEAR_REQUEST},
             status = IF(status IN ${PENDING}, 'expired', status)
            WHERE agent_id = ? AND action_id = ? AND delivery_seq = ?
              AND expires_at <= CURRENT_TIMESTAMP(3) AND ${CHUNK}`,
          scope,
        );
        return true; // ACK late results so the Agent can discard its local inbox.
      }
      if (!['queued', 'delivered', 'accepted', 'running'].includes(row.status)) return true;
      const ok = (input.status ?? 500) >= 200 && (input.status ?? 500) < 300;
      await execute(
        `UPDATE ${table} SET status = ?, response_status = ?, response_body = ?, error = ?
          WHERE agent_id = ? AND action_id = ? AND delivery_seq = ? AND ${CHUNK}
            AND status IN ${PENDING} AND expires_at > CURRENT_TIMESTAMP(3)`,
        [ok ? 'completed' : 'failed', input.status ?? 500,
          input.body == null ? null : JSON.stringify(input.body), ok ? null : 'agent action failed', ...scope],
      );
      // Never copy binary results into weacon_action_dispatches. Keeping the
      // terminal queue row also prevents duplicate callbacks refilling a slot.
      return true;
    },

    async release(transport: Transport, actionId: string): Promise<void> {
      await execute(
        `UPDATE ${TABLES[transport]} SET response_body = NULL${CLEAR_REQUEST},
           status = IF(status IN ${PENDING}, 'expired', status)
          WHERE action_id = ? AND ${CHUNK}`,
        [actionId],
      );
    },

    async sweep(transport: Transport): Promise<void> {
      const table = TABLES[transport];
      // READ COMMITTED avoids next-key locks between workers as the update
      // moves rows out of the pending range in the secondary index.
      await transaction(async (tx) => {
        // The generated flag also covers rows written by older releases.
        // Skip rows another Platform replica has already locked for cleanup.
        const rows = await tx.query<{ delivery_seq: string }>(
          `SELECT CAST(delivery_seq AS CHAR) AS delivery_seq
             FROM ${table} FORCE INDEX (${CLEANUP_INDEXES[transport]})
            WHERE cleanup_pending = 1 AND expires_at <= CURRENT_TIMESTAMP(3)
            ORDER BY expires_at, ${table}.delivery_seq LIMIT 200 FOR UPDATE SKIP LOCKED`,
        );
        if (rows.length === 0) return;
        await tx.execute(
          `UPDATE ${table} FORCE INDEX (PRIMARY)
              SET response_body = NULL${CLEAR_REQUEST},
                  status = IF(status IN ${PENDING}, 'expired', status)
            WHERE delivery_seq IN (${rows.map(() => 'CAST(? AS UNSIGNED)').join(', ')})
              AND cleanup_pending = 1 AND expires_at <= CURRENT_TIMESTAMP(3)`,
          rows.map((row) => row.delivery_seq),
        );
      }, { isolationLevel: 'READ COMMITTED' });
    },
  };
}

export const sessionChunkRetention = createSessionChunkRetention(
  executeWeacon, (sql, params) => queryOneWeaconRow<ChunkRow>(sql, params), withWeaconTransaction,
);

export async function releaseSessionChunk(transport: Transport, actionId: string): Promise<void> {
  try { await sessionChunkRetention.release(transport, actionId); }
  catch (error) {
    // The expiry sweep retries after DB recovery. Do not lose a successfully
    // read chunk just because its immediate cleanup failed.
    console.warn('[weacon-session-chunk] cleanup failed:', error instanceof Error ? error.message : error);
  }
}
