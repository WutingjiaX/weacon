'use client';

import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { TaskSelection } from './tasks-navigation';
import type { TaskRevealRequest } from './tasks-chat-reveal';

export const TASK_LIST_LIMIT = 10;

/** The input already includes pins in display order. Archives and local folders live outside this list. */
export function taskListWindow<T>(tasks: T[], expanded: boolean, managing: boolean) {
  const canToggle = !managing && tasks.length > TASK_LIST_LIMIT;
  return {
    rows: canToggle && !expanded ? tasks.slice(0, TASK_LIST_LIMIT) : tasks,
    toggleLabel: !canToggle ? null : expanded ? `只看前 ${TASK_LIST_LIMIT} 个` : `展示全部 ${tasks.length} 个任务`,
  };
}

export function useDevboxTaskLists({
  selection, taskReveal, tasksByAgent, selectedAgentId, batchAgentId, setCollapsedAgents,
}: {
  selection: TaskSelection;
  taskReveal: TaskRevealRequest | null;
  tasksByAgent: Record<string, { task_id: string }[]>;
  selectedAgentId?: string;
  batchAgentId?: string;
  setCollapsedAgents: Dispatch<SetStateAction<Record<string, boolean>>>;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const selectedRow = useRef<HTMLDivElement>(null);
  const { taskId } = selection;
  const handled = useRef<{ taskId: string; request: TaskSelection | null } | null>(null);
  const pendingScroll = useRef<string | null>(null);

  // Wait for the full list, then consume this navigation once. Polls and pin changes
  // and switching chats within a Task must respect a manual collapse.
  useEffect(() => {
    const previous = handled.current;
    if (previous?.taskId === taskId && (!taskReveal || previous.request === taskReveal)) return;
    handled.current = null;
    pendingScroll.current = null;
    if (!selectedAgentId || !taskId) return;
    const index = tasksByAgent[selectedAgentId]?.findIndex((task) => task.task_id === taskId) ?? -1;
    if (index < 0) return;
    handled.current = { taskId, request: taskReveal };
    if (index < TASK_LIST_LIMIT) return;
    // A centered Chat reveal owns the scroll once its row mounts. Jumping to
    // the Task first would interrupt the animation when the branch loads.
    if (!(taskReveal?.chatId && taskReveal.center)) pendingScroll.current = taskId;
    setCollapsedAgents((current) => current[selectedAgentId] ? { ...current, [selectedAgentId]: false } : current);
    if (batchAgentId !== selectedAgentId) {
      setExpanded((current) => current[selectedAgentId] ? current : { ...current, [selectedAgentId]: true });
    }
  }, [taskId, taskReveal, selectedAgentId, batchAgentId, tasksByAgent, setCollapsedAgents]);

  // On mobile the picker can mount after navigation, when its popover opens.
  function scrollToPendingTask() {
    const row = selectedRow.current;
    if (!taskId || pendingScroll.current !== taskId || !row?.getClientRects().length) return;
    pendingScroll.current = null;
    // Do not scroll the Task header back over a Chat already located by useTaskChatReveal.
    const chat = selection.chatId && row.parentElement?.querySelector<HTMLElement>('[data-task-chat-id][data-active="true"]');
    (chat || row).scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  useEffect(scrollToPendingTask);

  const toggleFocus = useRef<{ button: HTMLElement; firstExtra: boolean } | null>(null);
  useLayoutEffect(() => {
    const pending = toggleFocus.current;
    if (!pending) return;
    toggleFocus.current = null;
    const target = pending.firstExtra
      ? pending.button.parentElement?.querySelector<HTMLElement>('[data-first-extra-task] button[aria-expanded]')
      : pending.button;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [expanded]);

  function toggle(agentId: string, button: HTMLElement) {
    toggleFocus.current = { button, firstExtra: !expanded[agentId] };
    setExpanded((current) => ({ ...current, [agentId]: !current[agentId] }));
  }

  return { expanded, toggle, selectedRow, scrollToPendingTask };
}
