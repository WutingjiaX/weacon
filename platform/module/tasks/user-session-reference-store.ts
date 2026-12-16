import 'server-only';

import { randomUUID } from 'node:crypto';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { ensureUserSessionReferenceSchema, userSessionReferenceSchemaAvailable } from '../rds/schema';
import type { ChatProvider } from './providers';
import type { UserSessionSource } from './user-session-reference-sources';

export type UserSessionReferenceStatus = 'queued' | 'preparing' | 'fork_preparing' | 'ready' | 'failed' | 'deleting' | 'deleted';
export interface UserSessionReferenceRow {
  id: string;
  target_chat_id: string;
  target_task_id: string;
  target_agent_id: string;
  actor_sso_id: string;
  requirement_id: number;
  user_id: string;
  user_name: string;
  status: UserSessionReferenceStatus;
  total: number;
  completed: number;
  error: string | null;
  used_at: string | null;
  lease_token: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
}
export interface UserSessionReferenceSessionRow {
  reference_id: string;
  source_chat_id: string;
  source_task_id: string;
  source_agent_id: string;
  owner_sso_id: string;
  session_id: string;
  provider: ChatProvider;
  title: string | null;
  transfer_id: string;
  transfer_cleaned: number | boolean;
  status: 'pending' | 'ready' | 'deleting' | 'deleted';
  byte_size: number | null;
  sha256: string | null;
  snapshot_at: string | null;
}

export interface CreateUserSessionReferenceInput {
  targetChatId: string;
  targetTaskId: string;
  targetAgentId: string;
  actorSsoId: string;
  requirementId: number;
  userId: string;
  userName: string;
  sources: UserSessionSource[];
}

/** Serialize creates on the consumer task/chat, which also fences archival/deletion. */
export async function createUserSessionReference(input: CreateUserSessionReferenceInput): Promise<UserSessionReferenceRow> {
  await ensureUserSessionReferenceSchema();
  if (!input.sources.length) throw new Error('该用户尚无可读取的 session');
  return withWeaconTransaction(async (tx) => {
    const task = await tx.queryOne<{ status: string; archived_at: string | null; archive_job_id: string | null; requirement_id: number; agent_id: string }>(
      'SELECT status, archived_at, archive_job_id, requirement_id, agent_id FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [input.targetTaskId],
    );
    if (!task || task.archived_at || task.archive_job_id || ['deleting', 'archiving', 'archived'].includes(task.status)
      || Number(task.requirement_id) !== input.requirementId || task.agent_id !== input.targetAgentId) {
      throw new Error('当前 Task 已归档、删除或需求已变更');
    }
    const chat = await tx.queryOne<{ chat_id: string }>(
      `SELECT chat_id FROM weacon_task_chats WHERE chat_id = ? AND task_id = ?
        AND COALESCE(JSON_EXTRACT(settings_json, '$.userReferencesDeleting'), false) <> true FOR UPDATE`, [input.targetChatId, input.targetTaskId],
    );
    if (!chat) throw new Error('当前对话已删除');
    const existing = await tx.queryOne<UserSessionReferenceRow>(
      `SELECT * FROM weacon_chat_user_references WHERE target_chat_id = ? AND user_id = ? AND actor_sso_id = ?
        AND used_at IS NULL AND status IN ('queued','preparing','ready') ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [input.targetChatId, input.userId, input.actorSsoId],
    );
    if (existing) {
      if (Number(existing.requirement_id) !== input.requirementId || existing.target_agent_id !== input.targetAgentId
        || existing.actor_sso_id !== input.actorSsoId) {
        throw new Error('该用户引用由其他操作者创建或需求已变更，请先移除旧引用');
      }
      return existing;
    }
    const sources = [...new Map(input.sources.map((source) => [source.chatId, source])).values()]
      .sort((a, b) => a.chatId.localeCompare(b.chatId));
    for (const source of sources) {
      const valid = await tx.queryOne<{ chat_id: string }>(
        `SELECT tc.chat_id FROM weacon_task_chats tc JOIN weacon_tasks task ON task.task_id = tc.task_id
          WHERE tc.chat_id = ? AND tc.task_id = ? AND tc.owner_sso_id = ? AND tc.session_id = ?
            AND task.requirement_id = ? AND task.agent_id = ? AND task.status <> 'deleting'
            AND COALESCE(JSON_EXTRACT(tc.settings_json, '$.userReferencesDeleting'), false) <> true FOR UPDATE`,
        [source.chatId, source.taskId, source.ownerSsoId, source.sessionId, input.requirementId, source.agentId],
      );
      if (!valid || source.chatId === input.targetChatId) throw new Error('来源对话已删除或已变更，请重新选择用户');
    }
    const id = randomUUID();
    await tx.execute(
      `INSERT INTO weacon_chat_user_references
       (id,target_chat_id,target_task_id,target_agent_id,actor_sso_id,requirement_id,user_id,user_name,total)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [id, input.targetChatId, input.targetTaskId, input.targetAgentId, input.actorSsoId,
        input.requirementId, input.userId, input.userName, sources.length],
    );
    for (const source of sources) await tx.execute(
      `INSERT INTO weacon_chat_user_reference_sessions
        (reference_id,source_chat_id,source_task_id,source_agent_id,owner_sso_id,session_id,provider,title,transfer_id)
        VALUES (?,?,?,?,?,?,?,?,?)`,
      [id, source.chatId, source.taskId, source.agentId, source.ownerSsoId, source.sessionId, source.provider, source.title, randomUUID()],
    );
    return (await tx.queryOne<UserSessionReferenceRow>('SELECT * FROM weacon_chat_user_references WHERE id = ?', [id]))!;
  });
}

export async function getUserSessionReference(id: string): Promise<UserSessionReferenceRow | null> {
  await ensureUserSessionReferenceSchema();
  return queryOneWeaconRow<UserSessionReferenceRow>('SELECT * FROM weacon_chat_user_references WHERE id = ?', [id]);
}
export async function listUserSessionReferences(targetChatId: string, actorSsoId: string, includeDeleted = false): Promise<UserSessionReferenceRow[]> {
  await ensureUserSessionReferenceSchema();
  return queryWeaconRows<UserSessionReferenceRow>(
    `SELECT * FROM weacon_chat_user_references WHERE target_chat_id = ? AND actor_sso_id = ? ${includeDeleted ? '' : "AND status <> 'deleted'"} ORDER BY created_at`, [targetChatId, actorSsoId],
  );
}
export async function listUserSessionReferenceSessions(referenceId: string): Promise<UserSessionReferenceSessionRow[]> {
  await ensureUserSessionReferenceSchema();
  return queryWeaconRows<UserSessionReferenceSessionRow>(
    'SELECT * FROM weacon_chat_user_reference_sessions WHERE reference_id = ? ORDER BY source_chat_id', [referenceId],
  );
}

function validLeaseMs(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1000 || value > 3_600_000) throw new Error('Invalid reference lease duration');
  return value;
}
export async function claimUserSessionReference(id?: string, leaseMs = 120_000): Promise<UserSessionReferenceRow | null> {
  await ensureUserSessionReferenceSchema();
  validLeaseMs(leaseMs);
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<UserSessionReferenceRow>(
      `SELECT * FROM weacon_chat_user_references
        WHERE (status = 'queued' OR (status = 'preparing' AND lease_expires_at < CURRENT_TIMESTAMP(3)))
        ${id ? 'AND id = ?' : ''} ORDER BY created_at LIMIT 1 FOR UPDATE`, id ? [id] : [],
    );
    if (!row) return null;
    const token = randomUUID();
    await tx.execute(
      `UPDATE weacon_chat_user_references SET status = 'preparing', error = NULL,
       lease_token = ?, lease_expires_at = TIMESTAMPADD(MICROSECOND, ?, CURRENT_TIMESTAMP(3)) WHERE id = ?`,
      [token, leaseMs * 1000, row.id],
    );
    return { ...row, status: 'preparing', error: null, lease_token: token };
  });
}
export async function renewUserSessionReferenceLease(id: string, leaseToken: string, leaseMs = 120_000): Promise<boolean> {
  validLeaseMs(leaseMs);
  const result = await executeWeacon(
    `UPDATE weacon_chat_user_references SET lease_expires_at = TIMESTAMPADD(MICROSECOND, ?, CURRENT_TIMESTAMP(3))
      WHERE id = ? AND lease_token = ? AND status IN ('preparing','deleting','failed') AND lease_expires_at > CURRENT_TIMESTAMP(3)`,
    [leaseMs * 1000, id, leaseToken],
  );
  return result.affectedRows > 0;
}

export async function updateUserSessionReferenceSession(referenceId: string, sourceChatId: string, leaseToken: string, snapshot: {
  byteSize: number; sha256: string; snapshotAt: string | Date;
}): Promise<boolean> {
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<{ id: string }>(
      `SELECT id FROM weacon_chat_user_references WHERE id = ? AND status = 'preparing'
        AND lease_token = ? AND lease_expires_at > CURRENT_TIMESTAMP(3) FOR UPDATE`, [referenceId, leaseToken],
    );
    if (!row) return false;
    const updated = await tx.execute(
      `UPDATE weacon_chat_user_reference_sessions SET status = 'ready', byte_size = ?, sha256 = ?, snapshot_at = ?, transfer_cleaned = 0
        WHERE reference_id = ? AND source_chat_id = ? AND status IN ('pending','ready')`,
      [snapshot.byteSize, snapshot.sha256, snapshot.snapshotAt, referenceId, sourceChatId],
    );
    await tx.execute(
      `UPDATE weacon_chat_user_references SET completed =
        (SELECT COUNT(*) FROM weacon_chat_user_reference_sessions WHERE reference_id = ? AND status = 'ready') WHERE id = ?`,
      [referenceId, referenceId],
    );
    return updated.affectedRows > 0;
  });
}
export async function markUserSessionReferenceReady(id: string, leaseToken: string): Promise<boolean> {
  const result = await executeWeacon(
    `UPDATE weacon_chat_user_references SET status = 'ready', lease_token = NULL, lease_expires_at = NULL
      WHERE id = ? AND lease_token = ? AND status = 'preparing' AND completed = total
        AND lease_expires_at > CURRENT_TIMESTAMP(3)`, [id, leaseToken],
  );
  return result.affectedRows > 0;
}
export async function failUserSessionReference(id: string, leaseToken: string, error: string): Promise<boolean> {
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<{ id: string }>(
      `SELECT id FROM weacon_chat_user_references WHERE id = ? AND lease_token = ? AND status = 'preparing'
        AND lease_expires_at > CURRENT_TIMESTAMP(3) FOR UPDATE`, [id, leaseToken],
    );
    if (!row) return false;
    await tx.execute(
      `UPDATE weacon_chat_user_references SET status = 'failed', error = ?, lease_token = NULL, lease_expires_at = NULL WHERE id = ?`,
      [error.slice(0, 8000), id],
    );
    await tx.execute("UPDATE weacon_chat_user_reference_sessions SET status = 'deleting' WHERE reference_id = ?", [id]);
    return true;
  });
}

/** Can be called in the send/queue transaction, so draft cancellation cannot remove an accepted reference. */
export async function markUserSessionReferencesUsed(ids: string[], targetChatId: string, transaction?: WeaconTransaction, allowPreparing = false): Promise<void> {
  if (!ids.length) return;
  const perform = async (tx: WeaconTransaction) => {
    for (const id of [...new Set(ids)].sort()) {
      const row = await tx.queryOne<{ status: string }>(
        'SELECT status FROM weacon_chat_user_references WHERE id = ? AND target_chat_id = ? FOR UPDATE', [id, targetChatId],
      );
      if (!row || !(allowPreparing ? ['queued', 'preparing', 'ready'] : ['ready']).includes(row.status)) throw new Error('用户会话资料尚未准备完成或已失效');
      await tx.execute('UPDATE weacon_chat_user_references SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP(3)) WHERE id = ?', [id]);
    }
  };
  if (transaction) await perform(transaction); else await withWeaconTransaction(perform);
}

async function markDeleting(tx: WeaconTransaction, ids: string[]): Promise<void> {
  for (const id of ids) {
    await tx.execute(
      `UPDATE weacon_chat_user_references SET status = 'deleting', lease_token = NULL, lease_expires_at = NULL
        WHERE id = ? AND status NOT IN ('deleting','deleted')`, [id],
    );
    await tx.execute("UPDATE weacon_chat_user_reference_sessions SET status = 'deleting' WHERE reference_id = ? AND status <> 'deleted'", [id]);
  }
}
export async function cancelUnusedUserSessionReference(id: string, targetChatId: string, actorSsoId: string): Promise<boolean> {
  await ensureUserSessionReferenceSchema();
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<{ id: string }>(
      `SELECT id FROM weacon_chat_user_references WHERE id = ? AND target_chat_id = ? AND actor_sso_id = ?
        AND used_at IS NULL AND status NOT IN ('deleting','deleted') FOR UPDATE`, [id, targetChatId, actorSsoId],
    );
    if (!row) return false;
    await markDeleting(tx, [id]);
    return true;
  });
}

export async function scheduleUserSessionReferenceCleanup(input: {
  targetChatId?: string; targetTaskId?: string; sourceChatId?: string; sourceTaskId?: string;
}, transaction?: WeaconTransaction): Promise<void> {
  if (!await userSessionReferenceSchemaAvailable()) return;
  const clauses: string[] = [], params: string[] = [];
  if (input.targetChatId) { clauses.push('ref.target_chat_id = ?'); params.push(input.targetChatId); }
  if (input.targetTaskId) { clauses.push('ref.target_task_id = ?'); params.push(input.targetTaskId); }
  if (input.sourceChatId) {
    clauses.push('EXISTS (SELECT 1 FROM weacon_chat_user_reference_sessions session WHERE session.reference_id = ref.id AND session.source_chat_id = ?)');
    params.push(input.sourceChatId);
  }
  if (input.sourceTaskId) {
    clauses.push('EXISTS (SELECT 1 FROM weacon_chat_user_reference_sessions session WHERE session.reference_id = ref.id AND session.source_task_id = ?)');
    params.push(input.sourceTaskId);
  }
  if (!clauses.length) throw new Error('A cleanup scope is required');
  const perform = async (tx: WeaconTransaction) => {
    const rows = await tx.query<{ id: string }>(
      `SELECT ref.id FROM weacon_chat_user_references ref WHERE (${clauses.join(' OR ')})
        AND ref.status NOT IN ('deleting','deleted') ORDER BY ref.id FOR UPDATE`, params,
    );
    await markDeleting(tx, rows.map((row) => row.id));
  };
  if (transaction) await perform(transaction); else await withWeaconTransaction(perform);
}

export async function expireUnusedUserSessionReferences(): Promise<void> {
  if (!await userSessionReferenceSchemaAvailable()) return;
  await withWeaconTransaction(async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM weacon_chat_user_references WHERE status IN ('queued','preparing','fork_preparing','ready','failed')
        AND used_at IS NULL AND created_at < CURRENT_TIMESTAMP(3) - INTERVAL 1 DAY ORDER BY id LIMIT 100 FOR UPDATE`,
    );
    await markDeleting(tx, rows.map((row) => row.id));
  });
}

export async function listUserSessionReferenceCleanup(limit = 20): Promise<UserSessionReferenceRow[]> {
  if (!await userSessionReferenceSchemaAvailable()) return [];
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid cleanup limit');
  return queryWeaconRows<UserSessionReferenceRow>(
    `SELECT * FROM weacon_chat_user_references WHERE (status = 'deleting'
        OR (status = 'failed' AND EXISTS (SELECT 1 FROM weacon_chat_user_reference_sessions session
          WHERE session.reference_id = weacon_chat_user_references.id AND session.status = 'deleting')))
      AND (lease_expires_at IS NULL OR lease_expires_at < CURRENT_TIMESTAMP(3)) ORDER BY updated_at LIMIT ${limit}`,
  );
}
export async function claimUserSessionReferenceCleanup(id: string, leaseMs = 120_000): Promise<UserSessionReferenceRow | null> {
  validLeaseMs(leaseMs);
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<UserSessionReferenceRow>(
      `SELECT * FROM weacon_chat_user_references WHERE id = ? AND (status = 'deleting'
          OR (status = 'failed' AND EXISTS (SELECT 1 FROM weacon_chat_user_reference_sessions session
            WHERE session.reference_id = weacon_chat_user_references.id AND session.status = 'deleting')))
        AND (lease_expires_at IS NULL OR lease_expires_at < CURRENT_TIMESTAMP(3)) FOR UPDATE`, [id],
    );
    if (!row) return null;
    const token = randomUUID();
    await tx.execute(
      'UPDATE weacon_chat_user_references SET lease_token = ?, lease_expires_at = TIMESTAMPADD(MICROSECOND, ?, CURRENT_TIMESTAMP(3)) WHERE id = ?',
      [token, leaseMs * 1000, id],
    );
    return { ...row, lease_token: token };
  });
}
export async function markUserSessionReferenceDeleted(id: string, leaseToken: string): Promise<boolean> {
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<{ id: string }>(
      `SELECT id FROM weacon_chat_user_references WHERE id = ? AND lease_token = ? AND status IN ('deleting','failed')
        AND lease_expires_at > CURRENT_TIMESTAMP(3) FOR UPDATE`, [id, leaseToken],
    );
    if (!row) return false;
    await tx.execute('DELETE FROM weacon_chat_user_reference_sessions WHERE reference_id = ?', [id]);
    await tx.execute("UPDATE weacon_chat_user_references SET status = CASE WHEN status = 'failed' THEN 'failed' ELSE 'deleted' END, lease_token = NULL, lease_expires_at = NULL WHERE id = ?", [id]);
    return true;
  });
}


export interface UserSessionReferenceTransferCleanupRow {
  reference_id: string;
  source_chat_id: string;
  source_agent_id: string;
  transfer_id: string;
  target_agent_id: string;
}

/** Transfer caches can be removed as soon as the immutable reference is published. */
export async function markUserSessionReferenceTransferCleaned(referenceId: string, sourceChatId: string): Promise<void> {
  await executeWeacon(
    'UPDATE weacon_chat_user_reference_sessions SET transfer_cleaned = 1 WHERE reference_id = ? AND source_chat_id = ?',
    [referenceId, sourceChatId],
  );
}

export async function listUserSessionReferenceTransferCleanup(limit = 20): Promise<UserSessionReferenceTransferCleanupRow[]> {
  if (!await userSessionReferenceSchemaAvailable()) return [];
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid transfer cleanup limit');
  return queryWeaconRows<UserSessionReferenceTransferCleanupRow>(
    `SELECT session.reference_id, session.source_chat_id, session.source_agent_id, session.transfer_id, ref.target_agent_id
       FROM weacon_chat_user_reference_sessions session
       JOIN weacon_chat_user_references ref ON ref.id = session.reference_id
      WHERE ref.status = 'ready' AND session.transfer_cleaned = 0
      ORDER BY ref.updated_at, session.source_chat_id LIMIT ${limit}`,
  );
}
