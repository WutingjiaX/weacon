import 'server-only';
import { executeWeacon as execute, queryWeaconRows as query, withWeaconTransaction, type WeaconTransaction } from '../rds';
import type { TaskChatRow } from './registry';
import { forkChatSettings, forkUserReferenceIdentity } from './chat-fork';
import { randomUUID } from 'node:crypto';
import { ensureUserSessionReferenceSchema } from '../rds/schema';
import type { UserSessionReferenceRow, UserSessionReferenceSessionRow } from './user-session-reference-store';

export class ForkUserReferenceError extends Error { readonly code = 'FORK_USER_REFERENCE_INVALID'; }

export interface ForkUserReferenceMapping {
  sourceReferenceId: string; targetReferenceId: string; userId: string;
  sessions?: Array<{ sourceChatId?: string; chatId?: string; sessionId?: string; provider?: string; byteSize?: number; sha256?: string }>;
}

/** Freeze reverse indices before Agent can publish independently-owned files. */
export async function reserveForkUserReferences(input: {
  source: TaskChatRow; chatId: string; sessionId: string; agentId: string;
}): Promise<{ mappings: ForkUserReferenceMapping[]; committed: boolean }> {
  await ensureUserSessionReferenceSchema();
  return withWeaconTransaction(async (tx) => {
    const task = await tx.queryOne<{ agent_id: string; status: string; archive_job_id: string | null; deleting: boolean | number }>(
      `SELECT t.agent_id, t.status, t.archive_job_id,
        COALESCE(JSON_EXTRACT(c.settings_json, '$.userReferencesDeleting'), false) = true AS deleting
        FROM weacon_tasks t JOIN weacon_task_chats c ON c.task_id = t.task_id
        WHERE t.task_id = ? AND c.chat_id = ? AND c.owner_sso_id = ? FOR UPDATE`,
      [input.source.task_id, input.source.chat_id, input.source.owner_sso_id],
    );
    if (!task || task.agent_id !== input.agentId) throw new ForkUserReferenceError('来源对话已删除或开发机已变更，请重新发起 Fork');
    const chat = await tx.queryOne<{ session_id: string; task_id: string; owner_sso_id: string }>(
      'SELECT session_id, task_id, owner_sso_id FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [input.chatId],
    );
    if (chat) {
      if (chat.session_id !== input.sessionId || chat.task_id !== input.source.task_id || chat.owner_sso_id !== input.source.owner_sso_id) throw new ForkUserReferenceError('fork identity conflict');
      return { mappings: [], committed: true };
    }
    if (task.status === 'deleting' || task.archive_job_id || task.deleting) throw new ForkUserReferenceError('来源对话正在删除或归档，请稍后重新发起 Fork');
    // Source rows retain identity even after invalidation/purge. They let retries
    // recover the frozen parent mapping without admitting newly-created bundles.
    const parents = await tx.query<UserSessionReferenceRow>(
      'SELECT * FROM weacon_chat_user_references WHERE target_chat_id = ? ORDER BY id FOR UPDATE', [input.source.chat_id],
    );
    const reserved = await tx.query<UserSessionReferenceRow>(
      'SELECT * FROM weacon_chat_user_references WHERE target_chat_id = ? ORDER BY id FOR UPDATE', [input.chatId],
    );
    if (reserved.length) {
      const mappings = reserved.map((ref) => {
        const parent = parents.find((row) => forkUserReferenceIdentity(input.chatId, row.id) === ref.id);
        if (!parent || ref.target_task_id !== input.source.task_id || ref.target_agent_id !== input.agentId
          || parent.user_id !== ref.user_id || parent.actor_sso_id !== ref.actor_sso_id) throw new ForkUserReferenceError('Fork 用户引用身份不匹配，请重新发起 Fork');
        if (ref.status !== 'fork_preparing') throw new ForkUserReferenceError('Fork 用户会话资料已失效，请重新发起 Fork');
        return { sourceReferenceId: parent.id, targetReferenceId: ref.id, userId: ref.user_id };
      });
      return { mappings, committed: false };
    }
    const mappings: ForkUserReferenceMapping[] = [];
    for (const parent of parents.filter((row) => row.status === 'ready')) {
      const targetReferenceId = forkUserReferenceIdentity(input.chatId, parent.id);
      const sessions = await tx.query<UserSessionReferenceSessionRow>(
        "SELECT * FROM weacon_chat_user_reference_sessions WHERE reference_id = ? AND status = 'ready'", [parent.id],
      );
      if (sessions.length !== Number(parent.total) || !sessions.length) throw new ForkUserReferenceError('fork User 会话清单不完整');
      await tx.execute(
        `INSERT INTO weacon_chat_user_references
          (id,target_chat_id,target_task_id,target_agent_id,actor_sso_id,requirement_id,user_id,user_name,status,total,completed)
          VALUES (?,?,?,?,?,?,?,?,'fork_preparing',?,?)`,
        [targetReferenceId, input.chatId, input.source.task_id, input.agentId, parent.actor_sso_id,
          parent.requirement_id, parent.user_id, parent.user_name, parent.total, parent.completed],
      );
      for (const session of sessions) await insertForkSession(tx, targetReferenceId, session);
      mappings.push({ sourceReferenceId: parent.id, targetReferenceId, userId: parent.user_id });
    }
    return { mappings, committed: false };
  });
}

async function insertForkSession(tx: WeaconTransaction, targetReferenceId: string, session: UserSessionReferenceSessionRow) {
  await tx.execute(
    `INSERT INTO weacon_chat_user_reference_sessions
      (reference_id,source_chat_id,source_task_id,source_agent_id,owner_sso_id,session_id,provider,title,transfer_id,status,byte_size,sha256,snapshot_at,transfer_cleaned)
      VALUES (?,?,?,?,?,?,?,?,?,'ready',?,?,?,1)`,
    [targetReferenceId, session.source_chat_id, session.source_task_id, session.source_agent_id,
      session.owner_sso_id, session.session_id, session.provider, session.title, randomUUID(),
      session.byte_size, session.sha256, session.snapshot_at],
  );
}

/** Activate only the exact sealed Agent snapshot; cancelled reservations never revive. */
async function activateForkUserReferences(tx: WeaconTransaction, sourceChatId: string, targetChatId: string, mappings: ForkUserReferenceMapping[]) {
  const reserved = await tx.query<UserSessionReferenceRow>(
    'SELECT * FROM weacon_chat_user_references WHERE target_chat_id = ? ORDER BY id FOR UPDATE', [targetChatId],
  );
  const parents = await tx.query<UserSessionReferenceRow>(
    'SELECT * FROM weacon_chat_user_references WHERE target_chat_id = ? ORDER BY id FOR UPDATE', [sourceChatId],
  );
  const seen = new Set<string>();
  for (const mapping of mappings) {
    if (seen.has(mapping.targetReferenceId)) throw new ForkUserReferenceError('Fork 用户引用重复，请重新发起 Fork');
    seen.add(mapping.targetReferenceId);
    const ref = reserved.find((row) => row.id === mapping.targetReferenceId);
    const parent = parents.find((row) => row.id === mapping.sourceReferenceId);
    if (!ref || !parent || forkUserReferenceIdentity(targetChatId, parent.id) !== ref.id
      || ref.user_id !== mapping.userId || ref.actor_sso_id !== parent.actor_sso_id
      || ref.target_task_id !== parent.target_task_id || ref.target_agent_id !== parent.target_agent_id
      || ref.requirement_id !== parent.requirement_id) throw new ForkUserReferenceError('Fork 用户引用身份不匹配，请重新发起 Fork');
    if (ref.status !== 'fork_preparing') throw new ForkUserReferenceError('Fork 用户会话资料已失效，请重新发起 Fork');
    const sessions = await tx.query<UserSessionReferenceSessionRow>(
      "SELECT * FROM weacon_chat_user_reference_sessions WHERE reference_id = ? AND status = 'ready'", [ref.id],
    );
    const actual = mapping.sessions;
    if (!actual || actual.length !== sessions.length || sessions.length !== Number(ref.total)) throw new ForkUserReferenceError('fork User 会话清单不完整');
    const sourceIds = new Set(actual.map((row) => row.sourceChatId ?? row.chatId));
    if (sourceIds.size !== sessions.length || sessions.some((row) => !actual.some((item) =>
      (item.sourceChatId ?? item.chatId) === row.source_chat_id && item.sessionId === row.session_id
      && item.provider === row.provider && Number(item.byteSize) === Number(row.byte_size) && item.sha256 === row.sha256))) {
      throw new ForkUserReferenceError('Fork 用户会话资料校验不一致，请重新发起 Fork');
    }
    await tx.execute("UPDATE weacon_chat_user_references SET status = 'ready', used_at = CURRENT_TIMESTAMP(3) WHERE id = ?", [ref.id]);
  }
  // An empty first snapshot can be retried after its source gained references.
  // The Agent receipt stays frozen; retire any newly-reserved, unmapped extras.
  for (const ref of reserved.filter((row) => !seen.has(row.id))) {
    if (ref.status !== 'fork_preparing') continue;
    await tx.execute("UPDATE weacon_chat_user_references SET status = 'deleting', lease_token = NULL, lease_expires_at = NULL WHERE id = ?", [ref.id]);
    await tx.execute("UPDATE weacon_chat_user_reference_sessions SET status = 'deleting' WHERE reference_id = ?", [ref.id]);
  }
}


/** Copied bundles have independent ownership and retain reverse indices for source deletion. */
export async function cloneForkUserReferences(tx: WeaconTransaction, sourceChatId: string, targetChatId: string, mappings: ForkUserReferenceMapping[]) {
  if (!mappings.length) return;
  await ensureUserSessionReferenceSchema();
  for (const mapping of mappings) {
    if (mapping.targetReferenceId === mapping.sourceReferenceId) throw new Error('fork requires independent User reference ids');
    const source = await tx.queryOne<UserSessionReferenceRow>(
      "SELECT * FROM weacon_chat_user_references WHERE id = ? AND target_chat_id = ? AND status = 'ready' FOR UPDATE",
      [mapping.sourceReferenceId, sourceChatId],
    );
    if (!source || source.user_id !== mapping.userId) throw new Error('fork User 会话资料已失效，请重新发起');
    await tx.execute(
      `INSERT INTO weacon_chat_user_references
        (id,target_chat_id,target_task_id,target_agent_id,actor_sso_id,requirement_id,user_id,user_name,status,total,completed,used_at)
        VALUES (?,?,?,?,?,?,?,?,'ready',?,?,CURRENT_TIMESTAMP(3))`,
      [mapping.targetReferenceId, targetChatId, source.target_task_id, source.target_agent_id,
        source.actor_sso_id, source.requirement_id, source.user_id, source.user_name, source.total, source.completed],
    );
    const sessions = await tx.query<UserSessionReferenceSessionRow>(
      "SELECT * FROM weacon_chat_user_reference_sessions WHERE reference_id = ? AND status = 'ready'", [source.id],
    );
    if (sessions.length !== Number(source.total)) throw new Error('fork User 会话清单不完整');
    for (const session of sessions) await tx.execute(
      `INSERT INTO weacon_chat_user_reference_sessions
        (reference_id,source_chat_id,source_task_id,source_agent_id,owner_sso_id,session_id,provider,title,transfer_id,status,byte_size,sha256,snapshot_at,transfer_cleaned)
        VALUES (?,?,?,?,?,?,?,?,?,'ready',?,?,?,1)`,
      [mapping.targetReferenceId, session.source_chat_id, session.source_task_id, session.source_agent_id,
        session.owner_sso_id, session.session_id, session.provider, session.title, randomUUID(),
        session.byte_size, session.sha256, session.snapshot_at],
    );
  }
}

export async function createForkedChat(input: {
  chatId: string;
  sessionId: string;
  source: TaskChatRow;
}, executor = execute): Promise<void> {
  await executor(
    `INSERT INTO weacon_task_chats
       (chat_id, task_id, owner_sso_id, session_id, provider, settings_json, title, title_source, last_user_message_at, status, chat_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'explicit', COALESCE(?, CURRENT_TIMESTAMP), 'in_progress', ?)`,
    [input.chatId, input.source.task_id, input.source.owner_sso_id, input.sessionId, input.source.provider,
      input.source.settings_json ? JSON.stringify(forkChatSettings(input.source.settings_json)) : null,
      input.source.title ? `${Array.from(input.source.title).slice(0, 248).join('')} (fork)` : 'Fork 对话', input.source.last_user_message_at, input.source.chat_kind ?? 'task-chat'],
  );
}

export async function listChatResourceIds(ssoId: string, chatId: string): Promise<string[]> {
  const rows = await query<{ resource_id: string }>(
    "SELECT resource_id FROM weacon_chat_resources WHERE chat_id = ? AND owner_sso_id = ? AND status = 'ready'",
    [chatId, ssoId],
  );
  return rows.map((row) => row.resource_id);
}

export async function cloneChatResources(input: {
  ownerSsoId: string;
  sourceChatId: string;
  targetChatId: string;
  mappings: Array<{ sourceResourceId: string; targetResourceId: string }>;
}, executor = execute): Promise<void> {
  for (const mapping of input.mappings) {
    const copied = await executor(
      `INSERT INTO weacon_chat_resources
         (resource_id, owner_sso_id, agent_id, task_id, chat_id, kind, original_name, media_type, byte_size, sha256, width, height, status, used_at)
       SELECT ?, owner_sso_id, agent_id, task_id, ?, kind, original_name, media_type, byte_size, sha256, width, height, status, used_at
         FROM weacon_chat_resources
        WHERE resource_id = ? AND chat_id = ? AND owner_sso_id = ?`,
      [mapping.targetResourceId, input.targetChatId, mapping.sourceResourceId, input.sourceChatId, input.ownerSsoId],
    );
    if (copied.affectedRows !== 1) throw new Error('source attachment no longer exists');
  }
}


/** Metadata and attachment rows become visible together, including on retries. */
export async function commitForkedChat(input: {
  chatId: string;
  sessionId: string;
  source: TaskChatRow;
  mappings: Array<{ sourceResourceId: string; targetResourceId: string }>;
  userReferenceMappings?: ForkUserReferenceMapping[];
  userReferencesReserved?: boolean;
  agentChatActor?: import('../auth').SessionIdentity;
}): Promise<void> {
  await withWeaconTransaction(async (tx) => {
    // Lock the owning Task to serialize concurrent retries even before the Chat
    // row exists. This also prevents publishing into a concurrently deleted Task.
    const task = await tx.queryOne(
      'SELECT t.task_id FROM weacon_tasks t JOIN weacon_task_chats c ON c.task_id = t.task_id WHERE t.task_id = ? AND c.chat_id = ? AND c.owner_sso_id = ? FOR UPDATE',
      [input.source.task_id, input.source.chat_id, input.source.owner_sso_id],
    );
    if (!task) throw new Error('task no longer exists');
    const existing = await tx.queryOne<{ session_id: string; task_id: string; owner_sso_id: string }>(
      'SELECT session_id, task_id, owner_sso_id FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [input.chatId],
    );
    if (existing) {
      if (existing.session_id !== input.sessionId || existing.task_id !== input.source.task_id || existing.owner_sso_id !== input.source.owner_sso_id) throw new Error('fork identity conflict');
      return;
    }
    await createForkedChat(input, tx.execute);
    if (input.source.chat_kind === 'agent-chat') {
      if (!input.agentChatActor) throw new Error('缺少 Fork Agent 对话的授权');
      const { resolveAgentChatBinding, hashAgentChatInput, insertAgentChatRef } = await import('./agent-chats');
      const config = await resolveAgentChatBinding(input.source.chat_id, input.agentChatActor, tx);
      const key = hashAgentChatInput(['fork', input.source.chat_id, input.chatId]);
      await insertAgentChatRef(tx, { config, chatId: input.chatId, taskId: input.source.task_id,
        actorSsoId: input.agentChatActor.ssoId, source: 'fork', requestKey: key, inputHash: key });
    }
    await cloneChatResources({ ownerSsoId: input.source.owner_sso_id, sourceChatId: input.source.chat_id, targetChatId: input.chatId, mappings: input.mappings }, tx.execute);
    if (input.userReferencesReserved) await activateForkUserReferences(tx, input.source.chat_id, input.chatId, input.userReferenceMappings ?? []);
    else await cloneForkUserReferences(tx, input.source.chat_id, input.chatId, input.userReferenceMappings ?? []);
  });
}
