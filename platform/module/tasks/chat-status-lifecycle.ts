import 'server-only';

import { withWeaconTransaction } from '../rds';
import { ensureChatStatusSchema } from '../rds/schema';
import type { ChatProvider } from './providers';
import type { ChatStatus } from './chat-status';

type LifecycleStage = 'started' | 'chat-done' | 'chat-failed';
interface CompletedChatTurn {
  actionId: string;
  startedAt: string;
  completedAt: string;
}

interface LifecycleCursor {
  chatId: string;
  actionId: string;
  createdAt: string;
  startedAt?: string;
  stage: LifecycleStage;
  supersededActionIds: string[];
  lastCompleted?: CompletedChatTurn;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { return record(JSON.parse(value)); } catch { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function completedTurn(cursor: Record<string, unknown>, matchActionId?: string): CompletedChatTurn | undefined {
  if (cursor.stage === 'chat-done' && typeof cursor.actionId === 'string'
    && typeof cursor.startedAt === 'string' && typeof cursor.createdAt === 'string'
    && (!matchActionId || cursor.actionId === matchActionId)) {
    return { actionId: cursor.actionId, startedAt: cursor.startedAt, completedAt: cursor.createdAt };
  }
  const { actionId, startedAt, completedAt } = record(cursor.lastCompleted);
  if (typeof actionId === 'string' && typeof startedAt === 'string' && typeof completedAt === 'string'
    && (!matchActionId || actionId === matchActionId)) {
    return { actionId, startedAt, completedAt };
  }
}

// A late reliable callback can prove receipt even after the HTTP dispatch timed out.
export function hasChatTurnReceipt(settings: unknown, chatId: string, actionId: string): boolean {
  const cursor = record(record(settings).chatStatusLifecycle);
  if (cursor.chatId !== chatId) return false;
  if (cursor.actionId === actionId) return cursor.stage === 'started' || cursor.stage === 'chat-done'
    || (cursor.stage === 'chat-failed' && typeof cursor.startedAt === 'string');
  return Boolean(completedTurn(cursor, actionId));
}

export function completedChatTurnBounds(settings: unknown, chatId: string, actionId: string) {
  const cursor = record(record(settings).chatStatusLifecycle);
  const completed = cursor.chatId === chatId ? completedTurn(cursor, actionId) : undefined;
  return completed ? { startedAt: completed.startedAt, completedAt: completed.completedAt } : null;
}

/** Lifecycle metadata survives restarts, without persisting chat content or callback history. */
export async function updateChatStatusFromCallback(input: {
  agentId?: string;
  actionId?: string;
  createdAt?: string;
  provider: ChatProvider;
  stage: string;
  payload: Record<string, unknown>;
}): Promise<ChatStatus | null> {
  const { agentId, actionId, provider, stage, payload } = input;
  if (stage !== 'started' && stage !== 'chat-done' && stage !== 'chat-failed') return null;
  if (payload.operation !== undefined && payload.operation !== 'turn') return null;
  const chatId = typeof payload.chatId === 'string' ? payload.chatId : '';
  const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
  // Never give an undated outbox replay a new timestamp that could supersede a live turn.
  if (!agentId || !actionId || !chatId || !taskId || !input.createdAt || !Number.isFinite(Date.parse(input.createdAt))) return null;
  const createdAt = new Date(input.createdAt).toISOString();
  await ensureChatStatusSchema();
  return withWeaconTransaction(async (tx) => {
    const chat = await tx.queryOne<{ settings_json: unknown; chat_kind?: string }>(
      `SELECT tc.settings_json, tc.chat_kind FROM weacon_task_chats tc
         JOIN weacon_tasks t ON t.task_id = tc.task_id
        WHERE tc.chat_id = ? AND tc.task_id = ? AND tc.provider = ? AND t.agent_id = ?
        FOR UPDATE`,
      [chatId, taskId, provider, agentId],
    );
    if (!chat || chat.chat_kind === 'temporary-chat') return null;
    const saved = record(record(chat.settings_json).chatStatusLifecycle);
    const current = saved.chatId === chatId && typeof saved.actionId === 'string'
      && typeof saved.createdAt === 'string' && Number.isFinite(Date.parse(saved.createdAt)) ? saved : null;
    const supersededActionIds = current && Array.isArray(current.supersededActionIds)
      ? current.supersededActionIds.filter((id): id is string => typeof id === 'string') : [];
    if (current) {
      if (supersededActionIds.includes(actionId)) return null;
      if (current.actionId === actionId) {
        // A terminal callback seals its run, including when it arrives before started.
        // Retries must not overwrite a subsequent explicit status change.
        if (current.stage !== 'started' || stage === 'started') return null;
      } else {
        // A newer start may have been emitted before the old run's slow context
        // probe completed, then delivered after that completion on an outbox retry.
        const watermark = stage === 'started' && typeof current.startedAt === 'string'
          ? current.startedAt : String(current.createdAt);
        if (createdAt < watermark) return null;
        if (createdAt === watermark && !(stage === 'started' && current.stage !== 'started')) return null;
        // Claude can release its active turn before its context probe finishes.
        // Remember superseded runs so their later terminal callback cannot end a newer turn.
        supersededActionIds.push(String(current.actionId));
      }
    }
    const startedAt = stage === 'started' ? createdAt
      : current?.actionId === actionId && typeof current.startedAt === 'string' ? current.startedAt : undefined;
    // Keep the last successful bounds available after a queued turn starts.
    const lastCompleted = current ? completedTurn(current) : undefined;
    const cursor: LifecycleCursor = { chatId, actionId, createdAt, startedAt, stage, supersededActionIds: supersededActionIds.slice(-32), lastCompleted };
    const status = stage === 'started' ? 'in_progress' : stage === 'chat-done' ? 'in_review' : null;
    await tx.execute(
      `UPDATE weacon_task_chats
          SET status = COALESCE(?, status),
              settings_json = JSON_SET(COALESCE(settings_json, JSON_OBJECT()), '$.chatStatusLifecycle', CAST(? AS JSON))
        WHERE chat_id = ?`,
      [status, JSON.stringify(cursor), chatId],
    );
    return status;
  });
}
