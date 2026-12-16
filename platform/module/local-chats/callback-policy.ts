import 'server-only';
import { queryOneWeaconRow } from '../rds';
import { isLocalChat, isLocalTask } from './policy.mjs';

// Chat/Task kinds never change. Cache only existing identities so high-frequency
// managed progress callbacks do not add a database round trip per token.
const kinds = new Map<string, Promise<boolean | null>>();
const LIMIT = 5000;

async function localTarget(kind: 'chat' | 'task', id: string): Promise<boolean> {
  const key = `${kind}:${id}`;
  let pending = kinds.get(key);
  if (!pending) {
    pending = (async () => {
      const row = kind === 'chat'
        ? await queryOneWeaconRow<{ chat_kind: string; workspace_kind: string }>(
          `SELECT c.chat_kind, t.workspace_kind FROM weacon_task_chats c
           JOIN weacon_tasks t ON t.task_id = c.task_id WHERE c.chat_id = ? LIMIT 1`, [id])
        : await queryOneWeaconRow<{ chat_kind?: string; workspace_kind: string }>('SELECT workspace_kind FROM weacon_tasks WHERE task_id = ? LIMIT 1', [id]);
      return row ? isLocalChat(row) || isLocalTask(row) : null;
    })();
    if (kinds.size >= LIMIT) kinds.delete(kinds.keys().next().value!);
    kinds.set(key, pending);
    // Missing IDs must be looked up again after registration. Errors are not facts.
    void pending.then((value) => { if (value === null && kinds.get(key) === pending) kinds.delete(key); }, () => {
      if (kinds.get(key) === pending) kinds.delete(key);
    });
  }
  return Boolean(await pending);
}

/** External sessions have their own authenticated ingest API. Managed callbacks
 * must never mutate them, publish their transcript, or trigger execution queues. */
export async function isLocalManagedCallback(actionType: string | undefined, payload: unknown): Promise<boolean> {
  if (!actionType?.startsWith('task-') && actionType !== 'chat-session-transfer') return false;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const body = payload as Record<string, unknown>;
  if (typeof body.chatId === 'string' && body.chatId && await localTarget('chat', body.chatId)) return true;
  return typeof body.taskId === 'string' && Boolean(body.taskId) && await localTarget('task', body.taskId);
}
