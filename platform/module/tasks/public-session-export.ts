import 'server-only';
import { queryOneWeaconRow } from '../rds';
import { dispatchAction } from '../agents/registry';
import { ChatSessionTargetError, resolveChatSessionTarget } from './chat-session-target';
import { createSessionExportService, SessionExportError } from './session-export-service.mjs';

interface PublicSession {
  taskId: string;
  chatId: string;
  sessionId: string | null;
  provider: string;
  agentId: string;
  localSession?: { locatorId: string; providerHomeKey: string; sessionId: string };
}

// Both managed and registered terminal sessions use the same read-only export.
// Terminal sources require their persisted locator; never fall back to a managed home.
async function loadSession(taskId: string | null, chatId: string): Promise<PublicSession | null> {
  const row = await queryOneWeaconRow<PublicSession & { chatKind: string; workspaceKind: string; ownerSsoId: string }>(
    `SELECT chat.task_id AS taskId, chat.chat_id AS chatId,
            chat.session_id AS sessionId, chat.provider AS provider, task.agent_id AS agentId,
            chat.chat_kind AS chatKind, task.workspace_kind AS workspaceKind, chat.owner_sso_id AS ownerSsoId
       FROM weacon_task_chats chat
       JOIN weacon_tasks task ON task.task_id = chat.task_id
      WHERE chat.chat_kind <> 'temporary-chat' AND chat.chat_id = ? AND (? IS NULL OR chat.task_id = ?) LIMIT 1`,
    [chatId, taskId, taskId],
  );
  if (!row) return null;
  const { chatKind, workspaceKind, ownerSsoId, ...session } = row;
  if (chatKind === 'local-chat' || workspaceKind === 'local') {
    if (chatKind !== 'local-chat' || workspaceKind !== 'local') return null;
    const localSession = await queryOneWeaconRow<NonNullable<PublicSession['localSession']>>(
      `SELECT locator_id AS locatorId, provider_home_key AS providerHomeKey, native_session_id AS sessionId
         FROM weacon_local_chat_bindings
        WHERE chat_id = ? AND task_id = ? AND agent_id = ? AND owner_sso_id = ?
          AND provider = ? AND native_session_id = ? AND hidden_at IS NULL LIMIT 1`,
      [session.chatId, session.taskId, session.agentId, ownerSsoId, session.provider, session.sessionId],
    );
    if (!localSession) return null;
    return { ...session, localSession };
  }
  return session;
}

export const publicSessionExports = createSessionExportService({
  loadSession,
  loadSessionById: async (sessionId) => {
    try { return await loadSession(null, await resolveChatSessionTarget(sessionId)); }
    catch (error) {
      if (error instanceof ChatSessionTargetError) throw new SessionExportError(error.message, error.status);
      throw error;
    }
  },
  dispatch: dispatchAction,
});
