import { randomUUID } from 'node:crypto';
import type { WeaconTransaction } from '../rds';
import { normalizeChatTitle } from '../tasks/chat-title-normalize.mjs';
import { folderDisplayName, identityKey, LocalChatError } from './protocol';
import type { LocalChatBinding, LocalChatEvent, LocalChatReceipt } from './types';

export interface LocalAgentIdentity {
  agentId: string;
  ownerSsoId: string;
  bindingGeneration: string;
  bindingKey: string;
}

interface Folder { folder_id: string; cwd_absolute: string }
interface TaskBinding { task_id: string; branch_identity: string }
interface Receipt { chat_id: string; session_key: string; payload_key: string }
export interface AcceptedLocalChat extends LocalChatReceipt {
  changed: boolean;
  titleGeneration?: { actionId: string; text: string };
}

export type BeginLocalTitle = (tx: WeaconTransaction, chatId: string, title: string, actionId: string) => Promise<boolean>;

export function localChatSessionKey(identity: LocalAgentIdentity, provider: string, providerHomeKey: string, nativeSessionId: string): string {
  return identityKey(identity.ownerSsoId, identity.agentId, provider, providerHomeKey, nativeSessionId);
}

export function localAgentSessionClaimKey(identity: LocalAgentIdentity, sessionKey: string): string {
  return identityKey(identity.bindingGeneration, sessionKey);
}

/** The stable Agent row serializes local Chat writes and fences concurrent device rebinds. */
export async function lockActiveLocalAgent(tx: WeaconTransaction, identity: LocalAgentIdentity): Promise<void> {
  const agent = await tx.queryOne<{ owner_sso_id: string }>(
    'SELECT owner_sso_id FROM weacon_agents WHERE agent_id = ? FOR UPDATE', [identity.agentId],
  );
  // Recheck both ownership and the active consumed key under the Agent row lock:
  // a credential authenticated before a concurrent rebind cannot write for the old owner.
  const key = await tx.queryOne<{ key_value: string; owner_sso_id: string }>(
    `SELECT key_value, owner_sso_id FROM weacon_devbox_keys
      WHERE agent_id = ? AND consumed_at IS NOT NULL ORDER BY consumed_at DESC, id DESC LIMIT 1`, [identity.agentId],
  );
  if (!agent || agent.owner_sso_id !== identity.ownerSsoId || key?.owner_sso_id !== identity.ownerSsoId
    || key.key_value !== identity.bindingKey) {
    throw new LocalChatError('agent binding changed; reconnect before uploading', 401, 'LOCAL_CHAT_BINDING_CHANGED');
  }
}

export async function acceptLocalChatEvent(
  tx: WeaconTransaction,
  event: LocalChatEvent,
  identity: LocalAgentIdentity,
  beginTitle: BeginLocalTitle,
  archiveBridge = false,
): Promise<AcceptedLocalChat> {
  if (event.agentId !== identity.agentId) {
    throw new LocalChatError('agent binding changed; reconnect before uploading', 401, 'LOCAL_CHAT_BINDING_CHANGED');
  }
  await lockActiveLocalAgent(tx, identity);
  const sessionKey = localChatSessionKey(identity, event.provider, event.providerHomeKey, event.sessionId);
  const eventKey = identityKey(identity.ownerSsoId, identity.agentId, identity.bindingGeneration, event.eventId);
  const payloadKey = identityKey(JSON.stringify(event));
  const receipt = await tx.queryOne<Receipt>('SELECT * FROM weacon_local_chat_receipts WHERE event_key = ?', [eventKey]);
  if (receipt && (receipt.session_key !== sessionKey || receipt.payload_key !== payloadKey)) {
    throw new LocalChatError('eventId was already used for different data', 409, 'LOCAL_CHAT_EVENT_CONFLICT');
  }
  let binding = await tx.queryOne<LocalChatBinding>('SELECT * FROM weacon_local_chat_bindings WHERE session_key = ? FOR UPDATE', [sessionKey]);
  if (binding && (binding.owner_sso_id !== identity.ownerSsoId || binding.agent_id !== identity.agentId
    || binding.provider !== event.provider || binding.provider_home_key !== event.providerHomeKey
    || binding.native_session_id !== event.sessionId)) throw new LocalChatError('session identity collision', 409);
  const desktop = event.desktopRequestId ? await import('../desktop/launches') : null;
  const attachment = desktop && await desktop.desktopAttachment(tx, event, identity, sessionKey);
  if (binding && ((attachment && (attachment.row.chat_id !== binding.chat_id || attachment.row.task_id !== binding.task_id))
    || (Number(binding.desktop_mounted) === 1 && binding.binding_generation !== identity.bindingGeneration))) {
    throw new LocalChatError('原生会话已归属其他任务或设备绑定', 409);
  }
  if (receipt && binding) return result(binding, false, true, false);
  let created = false;
  if (!binding) {
    const mounted = Boolean(attachment && attachment.folderId === null);
    const folderId = attachment?.folderId ?? (await ensureFolder(tx, event, identity, archiveBridge)).folder_id;
    const taskId = attachment ? attachment.row.task_id : await ensureTask(tx, event, folderId, identity);
    const chatId = randomUUID();
    await tx.execute(
      `INSERT INTO weacon_task_chats
        (chat_id, task_id, owner_sso_id, session_id, provider, chat_kind, title, title_source, status)
       VALUES (?, ?, ?, ?, ?, 'local-chat', '新本地对话', 'initial_query', 'in_progress')`,
      [chatId, taskId, identity.ownerSsoId, event.sessionId, event.provider],
    );
    await tx.execute(
      `INSERT INTO weacon_local_chat_bindings
        (chat_id, task_id, folder_id, owner_sso_id, agent_id, provider, provider_home_key, native_session_id,
         session_key, locator_id, initial_cwd, latest_cwd, initial_branch, latest_branch, binding_generation${mounted ? ', desktop_mounted' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${mounted ? ', 1' : ''})`,
      [chatId, taskId, folderId, identity.ownerSsoId, identity.agentId, event.provider, event.providerHomeKey,
        event.sessionId, sessionKey, event.locatorId, event.cwd, event.cwd, event.branchName, event.branchName, identity.bindingGeneration],
    );
    binding = (await tx.queryOne<LocalChatBinding>('SELECT * FROM weacon_local_chat_bindings WHERE session_key = ? FOR UPDATE', [sessionKey]))!;
    // A genuinely new session can reveal its branch grouping again; hidden old chats stay tombstoned.
    if (!attachment) await tx.execute('UPDATE weacon_local_task_bindings SET hidden_at = NULL WHERE task_id = ?', [taskId]);
    if (desktop && attachment) await desktop.completeDesktopAttachment(tx, attachment.row, sessionKey, chatId);
    created = true;
  }
  const changed = binding.binding_generation !== identity.bindingGeneration || event.sequence > Number(binding.last_sequence);
  if (changed) {
    await tx.execute(
      `UPDATE weacon_local_chat_bindings
          SET locator_id = ?, latest_cwd = ?, latest_branch = ?, binding_generation = ?, last_sequence = ?,
              runtime_state = ?, last_seen_at = CURRENT_TIMESTAMP(3)
        WHERE chat_id = ?`,
      [event.locatorId, event.cwd, event.branchName, identity.bindingGeneration, event.sequence,
        event.runtimeState ?? binding.runtime_state, binding.chat_id],
    );
    if (event.eventType === 'prompt') await tx.execute(
      'UPDATE weacon_task_chats SET last_user_message_at = CURRENT_TIMESTAMP(3) WHERE chat_id = ?', [binding.chat_id],
    );
  }
  let titleGeneration: AcceptedLocalChat['titleGeneration'];
  // Even a delayed SessionStart may carry the first verified query. Its title CAS is independent of runtime order.
  const text = event.firstQuery?.trim();
  const title = text ? normalizeChatTitle(text) : null;
  if (!binding.hidden_at && title && text) {
    const actionId = randomUUID();
    if (await beginTitle(tx, binding.chat_id, title, actionId)) titleGeneration = { actionId, text };
  }
  await tx.execute(
    'INSERT INTO weacon_local_chat_receipts (event_key, session_key, payload_key, chat_id) VALUES (?, ?, ?, ?)',
    [eventKey, sessionKey, payloadKey, binding.chat_id],
  );
  // Bounded indexed maintenance; receipts contain hashes only and expire after 30 days.
  await tx.execute('DELETE FROM weacon_local_chat_receipts WHERE accepted_at < CURRENT_TIMESTAMP - INTERVAL 30 DAY LIMIT 100');
  return { ...result(binding, created, false, changed), titleGeneration };
}

function result(binding: LocalChatBinding, created: boolean, duplicate: boolean, changed: boolean): AcceptedLocalChat {
  return { folderId: Number(binding.desktop_mounted) === 1 ? null : binding.folder_id, taskId: binding.task_id, chatId: binding.chat_id,
    hidden: Boolean(binding.hidden_at), created, duplicate, changed };
}

async function ensureFolder(tx: WeaconTransaction, event: LocalChatEvent, identity: LocalAgentIdentity, archiveBridge: boolean): Promise<Folder> {
  const key = identityKey(event.cwd);
  const params = [identity.ownerSsoId, identity.agentId, key];
  const select = `SELECT * FROM weacon_local_folders WHERE owner_sso_id = ? AND agent_id = ? AND cwd_key = ?${archiveBridge ? ' AND archived_at IS NULL' : ''}`;
  let folder = await tx.queryOne<Folder>(select, params);
  if (!folder) {
    await tx.execute(
      `INSERT INTO weacon_local_folders (folder_id, owner_sso_id, agent_id, display_name, cwd_absolute, cwd_key)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [randomUUID(), identity.ownerSsoId, identity.agentId, Array.from(folderDisplayName(event.cwd)).slice(0, 255).join(''), event.cwd, key],
    );
    folder = await tx.queryOne<Folder>(
      select, params,
    );
  }
  if (!folder || folder.cwd_absolute !== event.cwd) throw new LocalChatError('folder identity collision', 409);
  return folder;
}

async function ensureTask(tx: WeaconTransaction, event: LocalChatEvent, folderId: string, identity: LocalAgentIdentity): Promise<string> {
  const branchIdentity = event.branchKind === 'detached' ? event.branchKey! : event.branchName;
  const key = identityKey(branchIdentity);
  const existing = await tx.queryOne<TaskBinding>(
    'SELECT * FROM weacon_local_task_bindings WHERE folder_id = ? AND branch_kind = ? AND branch_key = ?',
    [folderId, event.branchKind, key],
  );
  if (existing) {
    if (existing.branch_identity !== branchIdentity) throw new LocalChatError('branch identity collision', 409);
    return existing.task_id;
  }
  const taskId = randomUUID();
  await tx.execute(
    `INSERT INTO weacon_tasks
       (task_id, owner_sso_id, agent_id, name, branch_name, workspace_kind, repos, status, worktree_status, setup_status, setup_blocking)
     VALUES (?, ?, ?, ?, ?, 'local', '[]', 'ready', 'unmanaged', 'skipped', 0)`,
    [taskId, identity.ownerSsoId, identity.agentId, event.branchName, event.branchName],
  );
  await tx.execute(
    `INSERT INTO weacon_local_task_bindings (task_id, folder_id, branch_kind, branch_name, branch_identity, branch_key)
     VALUES (?, ?, ?, ?, ?, ?)`, [taskId, folderId, event.branchKind, event.branchName, branchIdentity, key],
  );
  return taskId;
}
