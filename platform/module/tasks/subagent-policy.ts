import 'server-only';
import { getSubagentEnabled } from '../auth/user-settings';
import { executeWeacon } from '../rds';
import { chatSettings } from './app-server';
import { getTaskForChatOwner, type TaskChatRow } from './registry';
import { dispatchAction, getAgent } from '../agents/registry';

const capabilityCache = new Map<string, { expires: number; supported: Promise<boolean> }>();
async function supportsSubchat(chat: TaskChatRow): Promise<boolean> {
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!task) return false;
  const agent = await getAgent(task.agent_id);
  const key = `${task.agent_id}:${agent?.version ?? ''}`;
  const cached = capabilityCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.supported;
  const supported = dispatchAction(task.agent_id, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000 })
    .then((reply) => reply.ok && (reply.body as { result?: { subchat?: number } } | null)?.result?.subchat === 1)
    .catch(() => false);
  if (capabilityCache.size >= 500) capabilityCache.clear();
  capabilityCache.set(key, { expires: Date.now() + 60_000, supported });
  return supported;
}

/** Compare the original event time atomically: outbox retries can arrive out of order. */
export async function rememberSubagentPermission(chatId: string, fullAccess: boolean, createdAt: unknown): Promise<void> {
  // An undated callback must never manufacture a new timestamp and supersede a known turn.
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) return;
  const permissionAt = new Date(createdAt).toISOString();
  await executeWeacon(
    `UPDATE weacon_task_chats
        SET settings_json = JSON_SET(COALESCE(settings_json, JSON_OBJECT()),
          '$.subagentFullAccess', CAST(? AS JSON), '$.subagentPermissionAt', ?)
      WHERE chat_id = ? AND (
        JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentPermissionAt')) IS NULL
        OR JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentPermissionAt')) < ?
        OR (JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentPermissionAt')) = ? AND ? = 0)
      )`,
    // Equal timestamps cannot turn a restriction into full access.
    [JSON.stringify(fullAccess), permissionAt, chatId, permissionAt, permissionAt, fullAccess ? 1 : 0],
  );
}

export async function prepareSubagentTurn(chat: TaskChatRow, collaboration = false): Promise<boolean> {
  if (chat.chat_kind === 'temporary-chat' || collaboration || chat.parent_chat_id || !await getSubagentEnabled(chat.owner_sso_id)) return false;
  // Older Agent releases retain their existing Claude-only behavior.
  return chat.provider === 'claude-code' || await supportsSubchat(chat);
}

export function subagentFullAccess(chat: TaskChatRow): boolean {
  const settings = chatSettings(chat.settings_json);
  return settings.subagentFullAccess !== false && settings.collaborationMode !== 'plan';
}
