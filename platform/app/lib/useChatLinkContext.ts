'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { withBase } from './basePath';
import { CHAT_SHARING_CHANGED_EVENT } from './chatSharingEvents';
import { ChatRunStateArbiter, nextChatRuntimeObservation } from '../tasks-chat-run-state';
import type { LocalChatTreePath } from '@/module/local-chats/types';

export const CHAT_LINK_REFRESH_TIMEOUT_MS = 10_000;

export interface ChatLinkContext<Chat, Task> {
  chat: Chat;
  task: Task;
  readOnly: boolean;
  localTreePath?: LocalChatTreePath;
}

/** Canonical Chat access is refreshed separately from the cached Task tree. */
export function useChatLinkContext<Chat extends { chat_id: string; running?: boolean; run_state?: 'idle' | 'running' | 'stale'; runtimeObservedOrder?: number }, Task>(selection: { chatId: string | null; taskId: string | null }) {
  const [deepLinkContext, setDeepLinkContext] = useState<ChatLinkContext<Chat, Task> | null>(null);
  const liveStates = useRef(new Map<string, { revision: number; running: boolean; observationOrder: number }>());
  const runArbiter = useRef(new ChatRunStateArbiter());
  const recordLocalRunState = useCallback((chatId: string, running: boolean) => {
    const previous = liveStates.current.get(chatId);
    const observationOrder = nextChatRuntimeObservation();
    liveStates.current.set(chatId, { revision: (previous?.revision ?? 0) + 1, running, observationOrder });
    runArbiter.current.recordLocal(chatId, running, Date.now(), observationOrder);
    setDeepLinkContext((current) => current?.chat.chat_id === chatId
      ? { ...current, chat: { ...current.chat, running, run_state: running ? 'running' : 'idle', runtimeObservedOrder: observationOrder } }
      : current);
    return observationOrder;
  }, []);
  useEffect(() => {
    if (!selection.taskId || !selection.chatId) {
      setDeepLinkContext(null);
      return;
    }
    let cancelled = false;
    let requestVersion = 0;
    let refreshing = false;
    let controller: AbortController | undefined;
    let deadline: number | undefined;
    const refresh = async (invalidate = false) => {
      if (refreshing && !invalidate) return;
      refreshing = true;
      const version = ++requestVersion;
      const observationOrder = nextChatRuntimeObservation();
      const localRevision = liveStates.current.get(selection.chatId!)?.revision ?? 0;
      controller?.abort();
      if (deadline !== undefined) window.clearTimeout(deadline);
      const requestController = new AbortController();
      controller = requestController;
      const requestDeadline = window.setTimeout(() => {
        if (cancelled || version !== requestVersion) return;
        requestVersion++;
        refreshing = false;
        deadline = undefined;
        requestController.abort();
      }, CHAT_LINK_REFRESH_TIMEOUT_MS);
      deadline = requestDeadline;
      try {
        const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(selection.chatId!)}`), { cache: 'no-store', signal: requestController.signal });
        const json = await res.json();
        if (!res.ok || !json.ok) throw new Error(json.error || '对话链接无效');
        // 关联需求中的 Chat 可属于另一个 Task；保留实际来源的权限和归档状态，
        // 页面仍按 URL 中的 taskId 选择列表与右侧任务面板。
        if (cancelled || version !== requestVersion || json.chat?.chat_id !== selection.chatId
          || json.task?.task_id !== json.chat?.task_id) return;
        setDeepLinkContext((current) => {
          const previous = current?.chat.chat_id === selection.chatId ? current.chat : null;
          const live = liveStates.current.get(selection.chatId!);
          const serverChat = json.chat as Chat;
          const hasSnapshot = serverChat.run_state === 'idle' || serverChat.run_state === 'running' || serverChat.run_state === 'stale';
          const snapshot = {
            chat_id: selection.chatId!,
            running: serverChat.running === true,
            run_state: hasSnapshot ? serverChat.run_state! : previous?.run_state ?? 'idle',
            runtimeObservedOrder: observationOrder,
          };
          // SSE/composer transitions observed after this HTTP request began win.
          // The existing grace also covers Agent heartbeat lag on the next poll.
          const runtime = live && live.revision !== localRevision
            ? { running: live.running, run_state: live.running ? 'running' as const : 'idle' as const, runtimeObservedOrder: live.observationOrder }
            : hasSnapshot ? runArbiter.current.reconcile([snapshot])[0]
              : { running: previous?.running ?? false, run_state: previous?.run_state ?? 'idle', runtimeObservedOrder: previous?.runtimeObservedOrder ?? 0 };
          return {
            task: json.task as Task,
            chat: { ...serverChat, running: runtime.running, run_state: runtime.run_state, runtimeObservedOrder: runtime.runtimeObservedOrder },
            readOnly: json.readOnly !== false,
            localTreePath: json.localTreePath,
          };
        });
      } catch {
        // A transient refresh failure keeps the last known metadata. Mutation
        // endpoints independently enforce the current server-side permission.
      } finally {
        window.clearTimeout(requestDeadline);
        if (deadline === requestDeadline) deadline = undefined;
        if (version === requestVersion) refreshing = false;
      }
    };
    const sharingChanged = (event: Event) => {
      if ((event as CustomEvent<{ chatId: string }>).detail?.chatId === selection.chatId) void refresh(true);
    };
    void refresh();
    // Read-only observers have no chat stream; polling also recovers missed SSE.
    const timer = window.setInterval(() => void refresh(), 5000);
    const refreshOnFocus = () => { void refresh(); };
    window.addEventListener(CHAT_SHARING_CHANGED_EVENT, sharingChanged);
    window.addEventListener('focus', refreshOnFocus);
    return () => {
      cancelled = true;
      controller?.abort();
      if (deadline !== undefined) window.clearTimeout(deadline);
      window.clearInterval(timer);
      window.removeEventListener(CHAT_SHARING_CHANGED_EVENT, sharingChanged);
      window.removeEventListener('focus', refreshOnFocus);
    };
  }, [selection.chatId, selection.taskId]);

  return [deepLinkContext, setDeepLinkContext, recordLocalRunState] as const;
}
