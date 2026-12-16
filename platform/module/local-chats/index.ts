import 'server-only';
import { queryOneWeaconRow, queryWeaconRows, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { ensureLocalChatsSchema, localAgentActivationsSchemaAvailable, localChatsSchemaAvailable, localFolderArchiveBridgeAvailable } from '../rds/schema';
import { beginChatTitleGeneration } from '../tasks/registry';
import { generateChatTitle } from '../tasks/chat-title';
import { publishChatEvent } from '../tasks/bus';
import { acceptLocalChatEvent, localAgentSessionClaimKey, localChatSessionKey, lockActiveLocalAgent,
  type AcceptedLocalChat, type LocalAgentIdentity } from './store';
import { LocalChatError, localRuntimeSnapshot } from './protocol';
import type { LocalChatBinding, LocalChatEvent, LocalSessionLocator } from './types';
import { notifyLocalCompletion } from './notifications';

export async function upsertLocalChat(event: LocalChatEvent, identity: LocalAgentIdentity, localPromptRelayReady = false) {
  await ensureLocalChatsSchema();
  const archiveBridge = await localFolderArchiveBridgeAvailable();
  const activationRequired = event.provider === 'dsh' || event.provider === 'antigravity';
  if (activationRequired && !await localAgentActivationsSchemaAvailable()) {
    throw new LocalChatError('本地 Agent 启动需要 Weacon schema migration 076', 503, 'LOCAL_AGENT_ACTIVATION_SCHEMA_REQUIRED');
  }
  const accepted = await withWeaconTransaction(async (tx) => {
    if (activationRequired) await requireAttachedLocalProvider(tx, event, identity);
    return acceptLocalChatEvent(tx, event, identity,
      (transaction, chatId, title, actionId) => beginChatTitleGeneration(chatId, title, actionId, { local: true, transaction }), archiveBridge);
  });
  publishLocalChatAcceptance(event, identity, accepted);
  // Like /api/callback, acknowledge only after the existing notifier succeeds.
  // Even a duplicate receipt retries notification after a lost response/send failure.
  if (!accepted.hidden && (accepted.folderId !== null || await (await import('./desktop-access')).canReadMountedNativeChat({
    chat_id: accepted.chatId, task_id: accepted.taskId, owner_sso_id: identity.ownerSsoId,
    provider: event.provider, session_id: event.sessionId,
  }, identity.ownerSsoId))) await notifyLocalCompletion(accepted.chatId, event, localPromptRelayReady, accepted.folderId === null);
  const { changed: _changed, titleGeneration: _titleGeneration, ...receipt } = accepted;
  return receipt;
}

async function requireAttachedLocalProvider(tx: WeaconTransaction, event: LocalChatEvent, identity: LocalAgentIdentity): Promise<void> {
  await lockActiveLocalAgent(tx, identity);
  const sessionKey = localChatSessionKey(identity, event.provider, event.providerHomeKey, event.sessionId);
  const activation = await tx.queryOne<{ chat_id: string }>(
    `SELECT activation.chat_id FROM weacon_local_agent_activations activation
      JOIN weacon_local_chat_bindings binding ON binding.chat_id = activation.chat_id
        AND binding.binding_generation = activation.binding_generation AND binding.hidden_at IS NULL
        AND binding.session_key = activation.session_key
        AND binding.locator_id = CONVERT(activation.locator_id USING utf8mb4) COLLATE utf8mb4_bin
      JOIN weacon_local_task_bindings branch ON branch.task_id = binding.task_id AND branch.hidden_at IS NULL
      JOIN weacon_agent_chat_refs ref ON ref.chat_id = activation.chat_id AND ref.task_id = binding.task_id AND ref.chat_deleted_at IS NULL
        AND ref.source = 'local' AND ref.agent_config_id = activation.agent_config_id
     WHERE activation.state = 'attached' AND activation.claim_key = ? AND activation.locator_id = ?`,
    [localAgentSessionClaimKey(identity, sessionKey), event.locatorId],
  );
  if (!activation) throw new LocalChatError('原生会话需要先完成 Agent 登记', 409, 'LOCAL_AGENT_ACTIVATION_REQUIRED');
}

export function publishLocalChatAcceptance(event: LocalChatEvent, identity: LocalAgentIdentity, accepted: AcceptedLocalChat): void {
  if (accepted.changed && !accepted.hidden) publishChatEvent({ chatId: accepted.chatId, eventId: event.eventId,
    stage: 'local-chat-updated', payload: { runtimeState: event.runtimeState, sequence: event.sequence } });
  if (accepted.titleGeneration) void generateChatTitle({
    chatId: accepted.chatId, taskId: accepted.taskId, agentId: identity.agentId, provider: event.provider,
    ...accepted.titleGeneration, localSession: { locatorId: event.locatorId, providerHomeKey: event.providerHomeKey, sessionId: event.sessionId },
  });
}

/** Internal callers must authorize the Chat before using its Agent-local locator. */
export async function getLocalChatBinding(chatId: string): Promise<LocalChatBinding | null> {
  if (!await localChatsSchemaAvailable()) return null;
  return queryOneWeaconRow<LocalChatBinding>('SELECT * FROM weacon_local_chat_bindings WHERE chat_id = ?', [chatId]);
}

export async function localSessionForChat(chatId: string): Promise<LocalSessionLocator | undefined> {
  const binding = await getLocalChatBinding(chatId);
  return binding && !binding.hidden_at ? { locatorId: binding.locator_id, providerHomeKey: binding.provider_home_key, sessionId: binding.native_session_id } : undefined;
}

export async function getLocalChatRuntime(chatId: string) {
  const binding = await getLocalChatBinding(chatId);
  return binding ? localRuntimeSnapshot(binding.runtime_state, binding.last_seen_at) : { running: false, run_state: 'stale' as const };
}

export async function decorateLocalChats<T extends { chat_id: string; chat_kind: string }>(chats: T[], ssoId?: string): Promise<T[]> {
  const localIds = chats.filter((chat) => chat.chat_kind === 'local-chat').map((chat) => chat.chat_id);
  if (!localIds.length) return chats;
  await ensureLocalChatsSchema();
  const bindings = await queryWeaconRows<LocalChatBinding>(
    `SELECT * FROM weacon_local_chat_bindings WHERE chat_id IN (${localIds.map(() => '?').join(',')})`, localIds,
  );
  const byChat = new Map(bindings.map((binding) => [binding.chat_id, binding]));
  const mountedIds = bindings.filter(binding => Number(binding.desktop_mounted) === 1).map(binding => binding.chat_id);
  const privateChats = ssoId && mountedIds.length
    ? await (await import('./desktop-access')).visibleMountedNativeChats(ssoId, mountedIds)
    : new Set<string>();
  return chats.flatMap(chat => {
    if (chat.chat_kind !== 'local-chat') return [chat];
    const binding = byChat.get(chat.chat_id);
    if (!binding || binding.hidden_at || (Number(binding.desktop_mounted) === 1 && !privateChats.has(chat.chat_id))) return [];
    return [{ ...chat, ...localRuntimeSnapshot(binding.runtime_state, binding.last_seen_at) }];
  });
}

/** Tombstones never call task-delete, worktree cleanup or provider actions. */
export async function hideLocalChat(ownerSsoId: string, chatId: string): Promise<boolean> {
  await ensureLocalChatsSchema();
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<{ agent_id: string }>(
      'SELECT agent_id FROM weacon_local_chat_bindings WHERE chat_id = ? AND owner_sso_id = ?', [chatId, ownerSsoId],
    );
    if (!row) return false;
    await tx.queryOne('SELECT agent_id FROM weacon_agents WHERE agent_id = ? FOR UPDATE', [row.agent_id]);
    await tx.execute('UPDATE weacon_local_chat_bindings SET hidden_at = CURRENT_TIMESTAMP(3) WHERE chat_id = ? AND owner_sso_id = ?', [chatId, ownerSsoId]);
    return true;
  });
}

export async function hideLocalTask(ownerSsoId: string, taskId: string): Promise<boolean> {
  await ensureLocalChatsSchema();
  return withWeaconTransaction(async (tx) => {
    const row = await tx.queryOne<{ agent_id: string }>(
      "SELECT agent_id FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ? AND workspace_kind = 'local'", [taskId, ownerSsoId],
    );
    if (!row) return false;
    await tx.queryOne('SELECT agent_id FROM weacon_agents WHERE agent_id = ? FOR UPDATE', [row.agent_id]);
    await tx.execute('UPDATE weacon_local_task_bindings SET hidden_at = CURRENT_TIMESTAMP(3) WHERE task_id = ?', [taskId]);
    await tx.execute('UPDATE weacon_local_chat_bindings SET hidden_at = CURRENT_TIMESTAMP(3) WHERE task_id = ? AND owner_sso_id = ?', [taskId, ownerSsoId]);
    return true;
  });
}

export type * from './types';
