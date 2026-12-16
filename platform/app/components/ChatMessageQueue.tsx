'use client';

import { DeleteOutlined, EnterOutlined, LoadingOutlined, PaperClipOutlined, RedoOutlined } from '@ant-design/icons';
import { Tooltip, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { matchesDevboxTargetSubmission, parseDevboxTargetMessage, type DevboxTargetPrompt } from '../lib/chatDevboxTarget.mjs';
import { chatMentionDisplayText, type ChatMention } from '../lib/chatMentions.mjs';
import { ChatAgentMentionText } from './ChatAgentMention';

import { ChatMessageOrigin, type MessageOrigin } from './ChatMessageOrigin';

const { Text } = Typography;

export const CHAT_MESSAGE_QUEUE_LIMIT = 3;

export interface ChatMessageQueueItem {
  origin?: MessageOrigin;
  id: string;
  text: string;
  mentions?: ChatMention[];
  resources?: Array<{ resourceId: string }>;
  attachmentCount?: number;
  blocked?: boolean;
  error?: string | null;
  status?: string;
  restoreOnFailure?: boolean;
  actionId?: string;
}

interface PendingQueueSubmission<T> {
  item: T;
  showInTimeline: boolean;
  actionId?: string;
  completed?: boolean;
  traexHistory?: TraexQueueHistoryBaseline & { submittedAt: number; completedAt?: number };
}

interface TraexQueueHistoryBaseline {
  actionId: string;
  existingKeys: ReadonlySet<string>;
}

interface QueueTimelineMessage {
  key?: string;
  kind: string;
  actionId?: string;
  text?: string;
  occurredAt?: string;
  resources?: Array<{ resourceId: string }>;
  clientMessageIds?: string[];
  nativeMessageIds?: string[];
  native?: boolean;
  localSubmission?: boolean;
}

const EMPTY_TIMELINE = [] as const;

/** Some TraeX snapshots store user text but no ID that can be joined to the queue. */
function matchTraexQueueHistory<T extends ChatMessageQueueItem>(pending: PendingQueueSubmission<T>[], messages: QueueTimelineMessage[]) {
  const paired = new Map<string, string>();
  if (!pending.some((entry) => entry.traexHistory && entry.completed)) return paired;
  const matches = new Map<string, string[]>();
  const claims = new Map<string, number>();
  for (const { item, traexHistory } of pending) {
    const text = item.text.trim();
    if (!traexHistory || !text || item.mentions?.some(({ kind }) => kind === 'agent' || kind === 'devbox')) continue;
    const resourceIds = (item.resources ?? []).map(({ resourceId }) => resourceId).sort();
    const keys = new Set<string>();
    for (const message of messages) {
      if (message.kind !== 'user' || !message.native || message.localSubmission || !message.key
        || message.actionId !== traexHistory.actionId || traexHistory.existingKeys.has(message.key)
        || message.clientMessageIds?.length || message.nativeMessageIds?.length || message.text?.trim() !== text) continue;
      const at = Date.parse(message.occurredAt ?? '');
      if (!Number.isFinite(at) || at < traexHistory.submittedAt || at > (traexHistory.completedAt ?? Infinity)) continue;
      const matchedIds = (message.resources ?? []).map(({ resourceId }) => resourceId).sort();
      if (resourceIds.length !== matchedIds.length || resourceIds.some((id, index) => id !== matchedIds[index])) continue;
      keys.add(message.key);
    }
    matches.set(item.id, [...keys]);
    for (const key of keys) claims.set(key, (claims.get(key) ?? 0) + 1);
  }
  for (const [id, keys] of matches) {
    if (keys.length === 1 && claims.get(keys[0]) === 1) paired.set(id, keys[0]);
  }
  return paired;
}

/** Queue rows and live/history events can arrive in either order. */
export function projectChatQueueFeedback<T extends ChatMessageQueueItem>(
  items: T[], pending: PendingQueueSubmission<T>[], messages: QueueTimelineMessage[],
) {
  const timelinePending: Array<T & { completed?: boolean }> = [];
  const confirmedIds: string[] = [];
  const matchedHistoryKeys: string[] = [];
  let completedSubmissionId: string | undefined;
  if (!items.length && !pending.length) return { queueItems: items, timelinePending: EMPTY_TIMELINE, confirmedIds, matchedHistoryKeys, completedSubmissionId };
  const deliveredIds = new Set<string>();
  const deliveredTargets = new Map<string, DevboxTargetPrompt>();
  for (const message of messages) {
    if (message.kind !== 'user' || message.localSubmission) continue;
    if (message.actionId) deliveredIds.add(message.actionId);
    for (const id of message.clientMessageIds ?? []) deliveredIds.add(id);
    for (const id of message.nativeMessageIds ?? []) deliveredIds.add(id);
    const target = parseDevboxTargetMessage(message.text);
    if (target) deliveredTargets.set(target.messageId, target);
  }
  const delivered = (item: T, actionId?: string) => deliveredIds.has(item.id) || Boolean(actionId && deliveredIds.has(actionId))
    || matchesDevboxTargetSubmission(deliveredTargets.get(item.id) ?? null, item.id, item.mentions);
  const queueItems = items.filter((item) => item.status === 'failed' || !delivered(item, item.actionId));
  const queuedById = new Map(items.map((item) => [item.id, item]));
  const head = queueItems[0];
  const readyHead = head?.status === 'queued' && !head.blocked && !head.error ? head : undefined;
  const historyMatches = matchTraexQueueHistory(pending, messages);
  for (const entry of pending) {
    const { item, actionId, showInTimeline, completed } = entry;
    const queued = queuedById.get(item.id);
    if (delivered(item, actionId) || (queued?.actionId && deliveredIds.has(queued.actionId))) {
      confirmedIds.push(item.id);
      continue;
    }
    if (queued) {
      // A healthy queue head can be returned before dispatch starts. Keep the
      // idle submission in the transcript across that intermediate snapshot.
      if (!showInTimeline || queued !== readyHead) continue;
      queueItems.shift();
    }
    if (completed) {
      const historyKey = historyMatches.get(item.id);
      if (historyKey) {
        confirmedIds.push(item.id);
        matchedHistoryKeys.push(historyKey);
      } else {
        completedSubmissionId = item.id;
        timelinePending.push({ ...item, completed: true });
      }
    } else if (showInTimeline) timelinePending.push(item);
    else queueItems.push({ ...item, status: 'submitting' });
  }
  return { queueItems, timelinePending: timelinePending.length ? timelinePending : EMPTY_TIMELINE, confirmedIds, matchedHistoryKeys, completedSubmissionId };
}

const QUEUE_STORAGE_VERSION = 1;

function queueStorageKey(chatId: string): string {
  return `weacon:chat-message-queue:v${QUEUE_STORAGE_VERSION}:${encodeURIComponent(chatId)}`;
}

/** The durable queue is deleted server-side; discard any unmigrated browser queue too. */
export function clearLegacyChatMessageQueue(chatId: string): void {
  try { window.localStorage.removeItem(queueStorageKey(chatId)); } catch { /* Storage may be unavailable. */ }
}

export function usePersistentChatMessageQueue<T extends ChatMessageQueueItem>(chatId: string, enabled = true) {
  const key = queueStorageKey(chatId);
  const [items, setItems] = useState<T[]>([]);
  const [pending, setPending] = useState<PendingQueueSubmission<T>[]>([]);
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);
  const pendingIds = useRef(new Set<string>());
  const reads = useRef({ issued: 0, applied: 0 });

  const forgetPending = useCallback((ids: string[], matchedHistoryKeys: string[] = []) => {
    if (!ids.length) return;
    for (const id of ids) pendingIds.current.delete(id);
    setPending((current) => current.filter(({ item }) => !ids.includes(item.id)).map((entry) => (
      entry.traexHistory && matchedHistoryKeys.length
        ? { ...entry, traexHistory: { ...entry.traexHistory, existingKeys: new Set([...entry.traexHistory.existingKeys, ...matchedHistoryKeys]) } }
        : entry
    )));
  }, []);

  const refresh = useCallback(async () => {
    if (!enabled) return [] as T[];
    const sequence = ++reads.current.issued;
    const query = new URLSearchParams();
    for (const id of pendingIds.current) query.append('track', id);
    const suffix = query.size ? `?${query}` : '';
    const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/queue${suffix}`));
    const body = await response.json() as { ok?: boolean; items?: T[]; tracked?: Array<{ id: string; actionId: string; status: string }> };
    if (!response.ok || !body.ok || !Array.isArray(body.items)) throw new Error('读取待发送队列失败');
    if (sequence > reads.current.applied) {
      reads.current.applied = sequence;
      const tracked = new Map(body.tracked?.map((entry) => [entry.id, entry]));
      const discarded = [...tracked.values()].filter(({ status }) => status === 'cancelled' || status === 'failed');
      forgetPending(discarded.map(({ id }) => id));
      setItems(body.items.filter(({ id }) => tracked.get(id)?.status !== 'cancelled'));
      const receivedAt = Date.now();
      if (tracked.size) setPending((current) => current.map((entry) => {
        const receipt = tracked.get(entry.item.id);
        if (!receipt) return entry;
        const completed = receipt.status === 'succeeded';
        if (entry.actionId === receipt.actionId && entry.completed === completed) return entry;
        const traexHistory = completed && entry.traexHistory && entry.traexHistory.completedAt === undefined
          ? { ...entry.traexHistory, completedAt: receivedAt } : entry.traexHistory;
        return { ...entry, actionId: receipt.actionId, completed, traexHistory };
      }));
    }
    return body.items;
  }, [chatId, enabled, forgetPending]);

  const request = useCallback(async (method: 'POST' | 'PATCH' | 'DELETE', item: T | { id: string }, restoreDraft = false) => {
    if (!enabled) throw new Error('本地对话不支持平台消息队列');
    const suffix = method === 'DELETE' ? `?id=${encodeURIComponent(item.id)}&restoreDraft=${restoreDraft ? 1 : 0}` : '';
    const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/queue${suffix}`), {
      method,
      ...(method === 'DELETE' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(item) }),
    });
    const body = await response.json().catch(() => null) as { ok?: boolean; error?: string; restoreDraft?: boolean } | null;
    if (!response.ok || !body?.ok) {
      if (response.status === 409) await refresh().catch(() => undefined);
      throw Object.assign(new Error(body?.error || '更新待发送队列失败'), { status: response.status });
    }
    // The mutation is committed once its response succeeds. A follow-up read
    // failure must not make the composer restore a prompt that is already in RDS.
    if (method === 'DELETE') forgetPending([item.id]);
    const refreshed = refresh().catch(() => undefined);
    if (method !== 'POST') await refreshed;
    return body;
  }, [chatId, enabled, forgetPending, refresh]);

  const enqueue = useCallback(async (item: T, showInTimeline = false, traexBaseline?: TraexQueueHistoryBaseline) => {
    pendingIds.current.add(item.id);
    const traexHistory = traexBaseline && { ...traexBaseline, submittedAt: Date.now() };
    setPending((current) => [...current.filter((entry) => entry.item.id !== item.id), { item, showInTimeline, traexHistory }]);
    try {
      return await request('POST', item);
    } catch (error) {
      forgetPending([item.id]);
      throw error;
    }
  }, [forgetPending, request]);

  useEffect(() => {
    if (!enabled) { setItems([]); setHydratedKey(key); return; }
    try {
      const stored = JSON.parse(window.localStorage.getItem(key) ?? '[]') as unknown;
      const legacy = Array.isArray(stored) ? stored.slice(0, CHAT_MESSAGE_QUEUE_LIMIT) as T[] : [];
      // One-time migration from the old browser-owned queue. message_id makes
      // repeated attempts idempotent when a tab reloads during migration.
      void (async () => {
        try {
          for (const item of legacy) await request('POST', item);
          window.localStorage.removeItem(key);
          await refresh();
        } finally {
          setHydratedKey(key);
        }
      })().catch(() => undefined);
    } catch {
      void refresh().catch(() => undefined).finally(() => setHydratedKey(key));
    }
  }, [enabled, key, refresh, request]);

  useEffect(() => {
    if (!enabled || hydratedKey !== key) return;
    const timer = window.setInterval(() => void refresh().catch(() => undefined), 2_000);
    return () => window.clearInterval(timer);
  }, [enabled, hydratedKey, key, refresh]);

  return {
    items,
    pending,
    forgetPending,
    refresh,
    enqueue,
    remove: async (id: string, recovery?: T): Promise<T | undefined> => {
      const item = items.find((candidate) => candidate.id === id) ?? recovery;
      const restoreDraft = Boolean(recovery) || item?.status === 'queued' || item?.status === 'failed';
      const result = await request('DELETE', { id }, restoreDraft);
      // Unknown delivery may already be executing. Only the server can prove
      // that the cancelled item was still safe to restore at mutation time.
      return restoreDraft && result.restoreDraft === true ? item : undefined;
    },
    retry: (id: string) => request('PATCH', { id }),
    hydrated: hydratedKey === key,
  };
}

export function ChatMessageQueue({
  items,
  onRemove,
  onRetry,
  onInject,
  canInject,
  injectingId,
}: {
  items: ChatMessageQueueItem[];
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onInject?: (id: string) => void;
  canInject?: (id: string) => boolean;
  injectingId?: string | null;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  if (items.length === 0) return null;

  return (
    <div aria-label="待发送消息队列" style={{ display: 'flex', flexDirection: 'column', gap: space[1], marginBottom: space[2] }}>
      {items.map((item, index) => (
        <div
          key={item.id}
          style={{
            display: 'flex',
            alignItems: 'center',
            minWidth: 0,
            minHeight: 28,
            padding: `0 ${space[2]}px`,
            border: `1px solid ${s.borderSecondary}`,
            borderRadius: radius.sm,
            background: s.controlSelectedBg,
          }}
        >
          <Text strong style={{ flex: '0 0 auto', width: 20, fontSize: typography.fontSize.xs }}>
            {index + 1}.
          </Text>
          {Boolean(item.attachmentCount ?? item.resources?.length) && (
            <span
              aria-label={`${item.attachmentCount ?? item.resources?.length ?? 0} 个附件`}
              style={{ display: 'inline-flex', alignItems: 'center', flex: '0 0 auto', gap: 2, marginRight: space[2], color: s.textSecondary, fontSize: typography.fontSize.xs }}
            >
              <PaperClipOutlined /> ×{item.attachmentCount ?? item.resources?.length}
            </span>
          )}
          <div style={{ minWidth: 0, flex: 1 }}>
            <ChatMessageOrigin origin={item.origin} />
            <Text ellipsis={{ tooltip: chatMentionDisplayText(item.text, item.mentions ?? []) || '（仅附件）' }} style={{ display: 'block', fontSize: typography.fontSize.sm }}>
              <ChatAgentMentionText text={item.text || '（仅附件）'} mentions={item.mentions} />
            </Text>
            {item.status === 'submitting' && <Text type="secondary" role="status" style={{ fontSize: typography.fontSize.xs }}>发送中</Text>}
            {(item.status === 'dispatch_unknown' || (item.blocked && item.error)) && (
              <Text type={item.status === 'dispatch_unknown' ? 'warning' : 'danger'} ellipsis={{ tooltip: item.error }} style={{ display: 'block', fontSize: typography.fontSize.xs }}>
                {item.status === 'dispatch_unknown'
                  ? '接收状态待确认，请先核对对话历史，勿重复发送'
                  : `${item.error}；可取消排队，移回输入框修改`}
              </Text>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', flex: '0 0 auto', gap: space[1], marginLeft: space[2] }}>
            {item.status !== 'submitting' && onInject && canInject?.(item.id) !== false && (
              <Tooltip title="引导当前对话">
                <button
                  type="button"
                  aria-label={`用队列中的第 ${index + 1} 条消息引导当前对话`}
                  onClick={() => onInject(item.id)}
                  disabled={Boolean(injectingId)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flex: '0 0 auto',
                    gap: space[1],
                    height: 22,
                    padding: `0 ${space[1]}px`,
                    border: 0,
                    borderRadius: radius.sm,
                    color: s.textTertiary,
                    background: 'transparent',
                    fontFamily: 'inherit',
                    fontSize: typography.fontSize.sm,
                    whiteSpace: 'nowrap',
                    cursor: injectingId ? 'not-allowed' : 'pointer',
                    opacity: injectingId && injectingId !== item.id ? 0.45 : 1,
                  }}
                >
                  {injectingId === item.id
                    ? <LoadingOutlined spin style={{ fontSize: typography.fontSize.xs }} />
                    : <EnterOutlined style={{ fontSize: typography.fontSize.xs, transform: 'scaleX(-1)' }} />}
                  <span>引导</span>
                </button>
              </Tooltip>
            )}
            {item.blocked && item.status !== 'dispatch_unknown' && (
              <Tooltip title={item.error || '重新发送'}>
                <button
                  type="button"
                  aria-label={`重试队列中的第 ${index + 1} 条消息`}
                  onClick={() => onRetry(item.id)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flex: '0 0 auto',
                    width: 22,
                    height: 22,
                    padding: 0,
                    border: 0,
                    borderRadius: radius.sm,
                    color: s.colorError,
                    background: 'transparent',
                    cursor: 'pointer',
                  }}
                >
                  <RedoOutlined style={{ fontSize: typography.fontSize.xs }} />
                </button>
              </Tooltip>
            )}
            {item.status !== 'submitting' && <Tooltip title={item.status === 'dispatch_unknown'
              ? '从列表移除；不会停止远端消息，也不会移回输入框'
              : '取消排队；输入框为空时移回修改'}>
              <button
                type="button"
                aria-label={`删除队列中的第 ${index + 1} 条消息`}
                disabled={injectingId === item.id || item.status === 'steering'}
                onClick={() => onRemove(item.id)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flex: '0 0 auto',
                  width: 22,
                  height: 22,
                  padding: 0,
                  border: 0,
                  borderRadius: radius.sm,
                  color: s.textTertiary,
                  background: 'transparent',
                  cursor: injectingId === item.id || item.status === 'steering' ? 'not-allowed' : 'pointer',
                  opacity: injectingId === item.id || item.status === 'steering' ? 0.45 : 1,
                }}
              >
                <DeleteOutlined style={{ fontSize: typography.fontSize.xs }} />
              </button>
            </Tooltip>}
          </div>
        </div>
      ))}
    </div>
  );
}
