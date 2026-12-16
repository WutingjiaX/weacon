'use client';

import { useCallback, useEffect, useRef } from 'react';
import { restoreChatComposerDraft, type ComposerDraft } from '../tasks-chat-composer-state';
import type { ChatMessageQueueItem } from './ChatMessageQueue';
import { nativeSteeringMessageIds } from '../lib/composerSubmitIntent.mjs';

type RecoveryItem = ChatMessageQueueItem & {
  mentions: ComposerDraft['mentions'];
  resources: ComposerDraft['resources'];
  collaborationTarget: ComposerDraft['collaborationTarget'];
};
type Event = { stage: string; actionId?: string; payload: { [key: string]: unknown } };
type Pending<T> = { id: string; draft: ComposerDraft; queueItem?: T };

export function useChatStartupRecovery<T extends RecoveryItem>(options: {
  taskId: string; chatId: string; enabled: boolean;
  provider?: 'claude-code' | 'antigravity';
  events: Event[]; items: T[]; draft: ComposerDraft;
  remove: (id: string, recovery?: T) => Promise<T | undefined>;
  apply: (draft: ComposerDraft) => void;
  notify: (text: string) => void;
}) {
  const provider = options.provider ?? 'claude-code';
  const label = provider === 'antigravity' ? 'Antigravity' : 'Claude';
  // Preserve Claude's existing persisted keys when sharing its recovery logic.
  const key = `weacon:${provider === 'claude-code' ? 'claude' : provider}-pending-input:${options.taskId}:${options.chatId}`;
  const current = useRef(options);
  current.current = options;
  const pending = useRef(new Map<string, Array<Pending<T>>>());
  const attempted = useRef(new Set<string>());
  const notified = useRef(new Set<string>());
  const retryAt = useRef(new Map<string, number>());
  const missingSessions = useRef(new Set<string>());
  const observe = useCallback((event: Event) => {
    if (event.actionId && event.stage === 'chat-failed' && event.payload.inputNotDelivered === true && event.payload.sessionExists === false) {
      missingSessions.current.add(`${key}:${event.actionId}`);
    }
  }, [key]);
  const remember = useCallback((id: string, draft: ComposerDraft, queueItem?: T) => {
    const entries = [...(pending.current.get(key) ?? []).filter((item) => item.id !== id), { id, draft, ...(queueItem ? { queueItem } : {}) }];
    pending.current.set(key, entries);
    try { window.localStorage.setItem(key, JSON.stringify(entries)); } catch { /* Keep the in-memory fallback. */ }
  }, [key]);
  const forget = useCallback((id: string) => {
    const entries = (pending.current.get(key) ?? []).filter((item) => item.id !== id);
    pending.current.set(key, entries);
    try {
      if (entries.length) window.localStorage.setItem(key, JSON.stringify(entries));
      else window.localStorage.removeItem(key);
    } catch { /* Best effort. */ }
  }, [key]);
  const missingSession = useCallback((id: string) => missingSessions.current.has(`${key}:${id}`), [key]);

  useEffect(() => {
    if (!options.enabled) return;
    if (!pending.current.has(key)) {
      try {
        const saved = JSON.parse(window.localStorage.getItem(key) ?? '[]') as Array<Pending<T>>;
        if (Array.isArray(saved)) pending.current.set(key, saved.filter((item) => item?.id && typeof item.draft?.input === 'string'
          && Array.isArray(item.draft.resources) && Array.isArray(item.draft.mentions)));
      } catch { /* No recoverable local submission. */ }
    }
    const entries = pending.current.get(key) ?? [];
    const nativeIds = entries.length ? nativeSteeringMessageIds(options.events) : new Set<string>();
    let submission: Pending<T> | undefined;
    for (const entry of entries) {
      const terminal = options.events.find((event) => ['chat-done', 'chat-failed'].includes(event.stage)
        && (event.actionId === entry.id || event.payload.messageId === entry.id));
      if (terminal) observe(terminal);
      if (nativeIds.has(entry.id) || (terminal && (terminal.stage !== 'chat-failed'
        || terminal.payload.inputNotDelivered !== true || terminal.payload.interrupted === true))) forget(entry.id);
      else if (terminal) submission ??= entry;
    }

    const queued = options.items.find((item) => item.restoreOnFailure && item.status === 'failed');
    const candidate: Pending<T> | undefined = queued
      ? { id: queued.actionId ?? queued.id, queueItem: queued, draft: { input: queued.text, resources: queued.resources, mentions: queued.mentions, collaborationTarget: queued.collaborationTarget ?? null } }
      : submission;
    if (!candidate) return;
    const attemptKey = `${key}:${candidate.id}`;
    if (attempted.current.has(attemptKey) || Date.now() < (retryAt.current.get(attemptKey) ?? 0)) return;
    // Leave a failed queue item available for manual recovery while a new draft exists.
    if (options.draft.input || options.draft.resources.length || options.draft.mentions.length || options.draft.collaborationTarget) {
      if (!notified.current.has(attemptKey)) {
        notified.current.add(attemptKey);
        options.notify(`${label} 暂时无法启动，原提示词已保留；当前草稿清空后会回填，请稍后重试。`);
      }
      return;
    }
    attempted.current.add(attemptKey);
    remember(candidate.id, candidate.draft, candidate.queueItem);
    const { taskId, chatId, remove, notify } = options;
    void (async () => {
      // The receipt rechecks the durable state so a stale poll cannot restore a
      // request that another tab has already retried or started executing.
      if (candidate.queueItem && !await remove(candidate.queueItem.id, candidate.queueItem)) throw new Error('消息状态已变化，请核对待发送队列');
      const active = current.current;
      const sameChat = active.taskId === taskId && active.chatId === chatId;
      const recovered = restoreChatComposerDraft(taskId, chatId, candidate.draft, sameChat ? active.draft : undefined);
      if (sameChat) {
        active.apply(recovered);
        notify(`${label} 暂时无法启动，提示词已回填到输入框，请稍后重试。`);
      }
      forget(candidate.id);
    })().catch((error: unknown) => {
      const status = error instanceof Error && 'status' in error ? Number(error.status) : 0;
      if (status === 0 || status >= 500) {
        attempted.current.delete(attemptKey);
        retryAt.current.set(attemptKey, Date.now() + 2_000);
      }
      if (current.current.chatId === chatId && !notified.current.has(`error:${attemptKey}`)) {
        notified.current.add(`error:${attemptKey}`);
        notify(error instanceof Error ? error.message : '恢复提示词失败，请从待发送队列移回输入框');
      }
    });
  }, [forget, key, label, observe, options, remember]);

  return { remember, forget, missingSession, observe };
}
