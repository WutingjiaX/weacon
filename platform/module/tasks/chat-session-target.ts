import 'server-only';
import { queryWeaconRows } from '../rds';

export class ChatSessionTargetError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Exact global identity lookup, independent of the caller's DevBox/provider/owner.
 * Bare legacy Chat IDs remain supported, but a collision never chooses a target.
 * Authorization and local-session read-only fences run on the resolved Chat.
 */
export async function resolveChatSessionTarget(sessionId: string, ownerSsoId?: string): Promise<string> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw new ChatSessionTargetError('invalid native session ID', 400);
  const ownedDesktop = ownerSsoId ? 'OR (chat.owner_sso_id = ? AND agent.owner_sso_id = ?)' : '';
  const owners = ownerSsoId ? [ownerSsoId, ownerSsoId] : [];
  const rows = await queryWeaconRows<{ chat_id: string }>(
    `SELECT chat.chat_id FROM weacon_task_chats chat
      JOIN weacon_tasks task ON task.task_id = chat.task_id
      JOIN weacon_agents agent ON agent.agent_id = task.agent_id
      WHERE chat.chat_kind <> 'temporary-chat'
        AND (chat.chat_kind <> 'local-chat' OR task.workspace_kind = 'local'
          ${ownedDesktop})
        AND ((chat.session_id = ? AND HEX(chat.session_id) = HEX(?))
        OR (chat.chat_id = ? AND HEX(chat.chat_id) = HEX(?)))
      ORDER BY chat.chat_id LIMIT 2`, [...owners, sessionId, sessionId, sessionId, sessionId],
  );
  if (!rows.length) throw new ChatSessionTargetError('session ID not found on Weacon; use a registered session or a Weacon Chat URL', 404);
  if (rows.length !== 1) throw new ChatSessionTargetError('session ID matches multiple Chats; use an explicit Weacon Chat URL', 409);
  return rows[0].chat_id;
}
