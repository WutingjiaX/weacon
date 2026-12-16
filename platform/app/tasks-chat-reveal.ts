'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import type { LocalChatTreePath } from '@/module/local-chats/types';
import type { TaskSelection } from './tasks-navigation';
import { revealUnseenTask, setTaskExpanded } from './tasks-expansion-state';

interface ChatRevealOptions {
  expandChatList?: boolean;
  center?: boolean;
}

export interface ChatRevealRequest extends ChatRevealOptions {
  taskId: string;
  chatId: string;
}

export type TaskRevealRequest = ChatRevealRequest | { taskId: string; chatId: null };
let request: TaskRevealRequest | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Explicit navigation can target the same URL after a manual collapse. */
export function requestTaskChatReveal(taskId: string, chatId: string | null, options?: ChatRevealOptions) {
  if (chatId) setTaskExpanded(taskId, true);
  request = { taskId, chatId, ...options };
  listeners.forEach((listener) => listener());
}

type ExpansionSetter = Dispatch<SetStateAction<Record<string, boolean>>>;
function expand(setter: ExpansionSetter, key: string, value: boolean, preserveChoice = false) {
  setter((current) => current[key] === value || (preserveChoice && current[key] !== undefined)
    ? current : { ...current, [key]: value });
}

export function useTaskChatReveal({
  selection, task, chat, localTreePath, setCollapsedAgents, setExpandedSubagentParents, setExpandedArchivedAgents,
}: {
  selection: TaskSelection;
  task: { agent_id?: string; archived_at?: string | null } | null;
  chat: { parent_chat_id?: string | null; chat_kind?: string } | null;
  localTreePath?: LocalChatTreePath;
  setCollapsedAgents: ExpansionSetter;
  setExpandedSubagentParents: ExpansionSetter;
  setExpandedArchivedAgents?: ExpansionSetter;
}) {
  const latest = useSyncExternalStore(subscribe, () => request, () => null);
  const taskReveal = latest?.taskId === selection.taskId && latest?.chatId === selection.chatId ? latest : null;
  const explicitReveal = taskReveal?.chatId ? taskReveal : null;
  // Depend on IDs, not polled metadata objects. Returning through browser history
  // or clicking the same notification creates a fresh navigation request.
  const localRequest = useMemo(() => localTreePath
    && localTreePath.taskId === selection.taskId && localTreePath.chatId === selection.chatId
    ? { ...localTreePath } : null,
  [selection.taskId, selection.chatId, localTreePath?.agentId, localTreePath?.folderId,
    localTreePath?.taskId, localTreePath?.chatId, Boolean(localTreePath?.archived), explicitReveal]);
  const [handledLocalRequest, setHandledLocalRequest] = useState<LocalChatTreePath | null>(null);
  const localReveal = localRequest !== handledLocalRequest ? localRequest : null;
  const dismissLocalReveal = useCallback(() => setHandledLocalRequest(localRequest), [localRequest]);
  // A reload has no in-memory click request. The canonical Chat supplies the
  // archive location before the lazily loaded archive list contains its Task.
  const archived = Boolean(task?.archived_at && task.agent_id);
  const archiveRequest = useMemo<ChatRevealRequest | null>(() => archived && selection.taskId && selection.chatId
    ? { taskId: selection.taskId, chatId: selection.chatId, expandChatList: true } : null,
  [archived, selection.taskId, selection.chatId]);
  const reveal = localRequest || chat?.chat_kind === 'local-chat' ? localReveal : explicitReveal ?? archiveRequest;
  const containerRef = useRef<HTMLDivElement>(null);
  const scrolledRequest = useRef<ChatRevealRequest | null>(null);

  useEffect(() => {
    if (!reveal) return;
    const restoring = reveal === archiveRequest;
    if (restoring) revealUnseenTask(reveal.taskId);
    else if (!localReveal) setTaskExpanded(reveal.taskId, true);
    const agentId = localReveal?.agentId ?? task?.agent_id;
    if (agentId) {
      expand(setCollapsedAgents, agentId, false, restoring);
      if ((localReveal ? localReveal.archived : task?.archived_at) && setExpandedArchivedAgents) {
        expand(setExpandedArchivedAgents, agentId, true, restoring);
      }
    }
    if (chat?.parent_chat_id) expand(setExpandedSubagentParents, chat.parent_chat_id, true, restoring);
  }, [reveal, localReveal, archiveRequest, task?.agent_id, task?.archived_at, chat?.parent_chat_id,
    setCollapsedAgents, setExpandedSubagentParents, setExpandedArchivedAgents]);

  // The mobile picker can mount after the parent effect. Its afterOpenChange
  // callback uses the same one-shot scroll once the popup has settled.
  const scrollToPendingChat = useCallback(() => {
    const container = containerRef.current;
    if (!reveal || scrolledRequest.current === reveal) return true;
    if (!container) return false;
    // A collaboration can also have a row in its initiating Task.
    const row = [...container.querySelectorAll<HTMLElement>('[data-task-chat-id]')]
      .find(({ dataset }) => dataset.active === 'true' && dataset.taskId === reveal.taskId
        && dataset.taskChatId === reveal.chatId);
    if (!row || row.getClientRects().length === 0) return false;
    if (reveal === explicitReveal && explicitReveal.center) {
      // Keep the motion inside the tree. The browser clamps either end of a short list.
      const rect = row.getBoundingClientRect();
      const offset = rect.top - container.getBoundingClientRect().top - container.clientTop;
      container.scrollTo({
        top: container.scrollTop + offset + (rect.height - container.clientHeight) / 2,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    } else {
      row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    scrolledRequest.current = reveal;
    if (localReveal) dismissLocalReveal();
    return true;
  }, [reveal, explicitReveal, localReveal, dismissLocalReveal]);

  // Lists and owner groups mount after asynchronous loading/expansion.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || scrollToPendingChat()) return;
    const observer = new MutationObserver(() => { if (scrollToPendingChat()) observer.disconnect(); });
    observer.observe(container, { childList: true, subtree: true, attributes: true });
    return () => observer.disconnect();
  });

  return { reveal, taskReveal, localReveal, dismissLocalReveal, containerRef, scrollToPendingChat };
}
