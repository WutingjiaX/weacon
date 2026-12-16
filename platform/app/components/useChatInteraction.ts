'use client';

import { useCallback, useRef, useState } from 'react';
import { withBase } from '../lib/basePath';
import { useKeyedPollingRefresh } from '../lib/useKeyedPollingRefresh';
import type { AskUserInteraction } from './AskUserQuestionCard';

export interface ChatInteractionSnapshot {
  ok?: boolean;
  error?: string;
  steering?: { supported?: boolean; canSteer?: boolean; runId?: string; reason?: string };
  active?: boolean;
  pending?: AskUserInteraction | null;
  turnActive?: boolean;
  phase?: string;
  backgroundTasks?: unknown[];
}

/** The question recovery and composer capability consumers share one 3s query. */
export function useChatInteraction(chatId: string, enabled: boolean) {
  const identity = useRef({ chatId, enabled, generation: 0 });
  if (identity.current.chatId !== chatId || identity.current.enabled !== enabled) {
    identity.current = { chatId, enabled, generation: identity.current.generation + 1 };
  }
  const generation = identity.current.generation;
  const [observed, setObserved] = useState<{
    chatId: string; snapshot: ChatInteractionSnapshot; generation: number;
  } | null>(null);
  const refreshKey = useKeyedPollingRefresh(enabled ? [chatId] : [], async (id, signal) => {
    const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(id)}/interaction`), { cache: 'no-store', signal });
    const snapshot = await response.json() as ChatInteractionSnapshot;
    if (!response.ok) throw new Error(snapshot.error || '无法确认当前对话状态');
    if (!signal.aborted) setObserved({ chatId: id, snapshot, generation });
    return snapshot;
  }, 3_000);
  const refresh = useCallback(() => refreshKey(chatId, false), [chatId, refreshKey]);
  // A stopped poll's snapshot must not resurrect a question when the next turn starts.
  const snapshot = enabled && observed?.chatId === chatId && observed.generation === generation ? observed.snapshot : null;
  return { snapshot, refresh };
}
