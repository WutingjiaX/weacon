import 'server-only';
import { randomUUID } from 'node:crypto';
import { executeWeacon, withWeaconTransaction } from '../rds';
import { withChatPreferenceLock } from './chat-preference-lock';

type Mode = 'default' | 'plan';
function record(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') { try { return record(JSON.parse(value)); } catch { return {}; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Called under the existing preference lock; even selecting the same mode
 * fences callbacks emitted before this explicit user choice. */
export async function saveDshPlanPreference(owner: string, chatId: string, mode: Mode): Promise<string> {
  const revision = randomUUID();
  await executeWeacon(`UPDATE weacon_task_chats SET settings_json = JSON_SET(
    COALESCE(settings_json, JSON_OBJECT()), '$.collaborationMode', ?, '$.dshPlanRevision', ?)
    WHERE chat_id = ? AND owner_sso_id = ? AND provider = 'dsh'`, [mode, revision, chatId, owner]);
  return revision;
}

/** Mirror the native mode through the shared callback path. The final callback
 * repeats the latest native mode so retrying a progress event cannot race FIFO. */
export async function applyDshModeCallback(input: {
  agentId?: string; actionId?: string; chatId: string; taskId: unknown; sessionId: unknown;
  mode: unknown; revision: unknown; seq: unknown;
}): Promise<boolean> {
  if (!input.agentId || !input.actionId || !input.taskId || !input.sessionId
    || (input.mode !== 'plan' && input.mode !== 'default') || typeof input.revision !== 'string'
    || !Number.isSafeInteger(input.seq) || Number(input.seq) < 0) return false;
  return withChatPreferenceLock(input.chatId, () => withWeaconTransaction(async tx => {
    const row = await tx.queryOne<{ settings_json: unknown }>(`SELECT tc.settings_json
      FROM weacon_task_chats tc JOIN weacon_tasks t ON t.task_id = tc.task_id
      WHERE tc.chat_id = ? AND tc.task_id = ? AND tc.session_id = ? AND tc.provider = 'dsh'
        AND t.agent_id = ? FOR UPDATE`, [input.chatId, input.taskId, input.sessionId, input.agentId]);
    if (!row) return false;
    const settings = record(row.settings_json);
    if ((settings.dshPlanRevision ?? '') !== input.revision
      || record(settings.chatStatusLifecycle).actionId !== input.actionId) return false;
    const previous = record(settings.dshModeCursor);
    if (previous.actionId === input.actionId && Number(previous.seq) >= Number(input.seq)) return false;
    await tx.execute(`UPDATE weacon_task_chats SET settings_json = JSON_SET(
      COALESCE(settings_json, JSON_OBJECT()), '$.collaborationMode', ?, '$.dshModeCursor', CAST(? AS JSON))
      WHERE chat_id = ?`, [input.mode, JSON.stringify({ actionId: input.actionId, seq: input.seq }), input.chatId]);
    return true;
  }));
}
