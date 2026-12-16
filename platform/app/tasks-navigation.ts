'use client';

import { useCallback, useMemo } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

export interface TaskSelection {
  taskId: string | null;
  chatId: string | null;
}

export type TaskBoardTab = 'overview' | 'work';

/** Stable deep link used by entry points outside the tasks page, such as notifications. */
export function taskChatHref(taskId: string, chatId: string): string {
  return `/tasks?task=${encodeURIComponent(taskId)}&chat=${encodeURIComponent(chatId)}`;
}

/**
 * The only owner of task/chat route selection. The URL is the source of truth;
 * callers issue navigation commands and derive resolved task/chat rows from the
 * returned ids instead of mirroring them into component state.
 */
export function useTaskNavigation(): {
  selection: TaskSelection;
  boardTab: TaskBoardTab;
  selectBoardTab: (tab: TaskBoardTab) => void;
  selectTask: (taskId: string) => void;
  selectChat: (taskId: string, chatId: string, source?: 'lineage') => void;
  clearSelection: () => void;
} {
  const router = useRouter();
  const searchParams = useSearchParams();
  const query = searchParams.toString();
  const boardTab: TaskBoardTab = searchParams.get('boardTab') === 'overview' ? 'overview' : 'work';

  const selection = useMemo<TaskSelection>(() => {
    const taskId = searchParams.get('task');
    return {
      taskId,
      // A chat without its owning task is not a valid route state.
      chatId: taskId && searchParams.get('view') !== 'board' ? searchParams.get('chat') : null,
    };
  }, [searchParams]);

  const navigate = useCallback(
    (next: TaskSelection, history: 'push' | 'replace' = 'replace', tab?: TaskBoardTab) => {
      const params = new URLSearchParams(query);
      const previousTaskId = params.get('task');
      if (next.taskId) params.set('task', next.taskId);
      else params.delete('task');
      if (next.taskId && next.chatId) params.set('chat', next.chatId);
      else params.delete('chat');
      if (next.taskId && !next.chatId) {
        params.set('view', 'board');
        if (tab) params.set('boardTab', tab);
        else if (previousTaskId !== next.taskId) params.delete('boardTab');
      } else {
        params.delete('view');
        params.delete('boardTab');
      }
      params.delete('rightPanelTab');
      // Resource focus is a one-shot command and must never follow a later
      // manual task/chat selection.
      params.delete('resource');
      const nextQuery = params.toString();
      if (nextQuery === query) return;
      const href = `/tasks${nextQuery ? `?${nextQuery}` : ''}`;
      if (history === 'push') router.push(href, { scroll: false });
      else if (selection.chatId && next.chatId && next.taskId === previousTaskId) {
        // The Task page owns Chat selection on the client. Next syncs native history into useSearchParams.
        window.history.replaceState(null, '', `${window.location.pathname}?${nextQuery}`);
      } else router.replace(href, { scroll: false });
    },
    [query, router, selection.chatId],
  );

  const selectTask = useCallback(
    (taskId: string) => navigate({ taskId, chatId: null }),
    [navigate],
  );
  const selectChat = useCallback(
    (taskId: string, chatId: string, source?: 'lineage') => {
      // The source may only be readable via its shared URL. Keep it reachable via Back.
      if (source === 'lineage' && taskId === selection.taskId && chatId === selection.chatId) return;
      const push = source === 'lineage' || (selection.taskId && !selection.chatId);
      navigate({ taskId, chatId }, push ? 'push' : 'replace');
    },
    [navigate, selection.taskId, selection.chatId],
  );
  const selectBoardTab = useCallback((tab: TaskBoardTab) => {
    if (selection.taskId && !selection.chatId) navigate({ taskId: selection.taskId, chatId: null }, 'replace', tab);
  }, [navigate, selection.taskId, selection.chatId]);
  const clearSelection = useCallback(() => navigate({ taskId: null, chatId: null }), [navigate]);

  return { selection, boardTab, selectBoardTab, selectTask, selectChat, clearSelection };
}
