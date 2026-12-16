'use client';

import { useSyncExternalStore } from 'react';

type TaskExpansionState = Readonly<Record<string, boolean>>;

const EMPTY_EXPANSION_STATE: TaskExpansionState = {};

let expansionState: TaskExpansionState = EMPTY_EXPANSION_STATE;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return expansionState;
}

function emit(next: TaskExpansionState) {
  if (next === expansionState) return;
  expansionState = next;
  listeners.forEach((listener) => listener());
}

/**
 * Task tree expansion is navigation UI state, not task/chat route selection.
 * Keep it outside TasksView so a notification-driven route refresh cannot reset
 * the user's existing expanded and collapsed choices.
 */
export function useTaskExpansionState(): TaskExpansionState {
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_EXPANSION_STATE);
}

export function setTaskExpanded(taskId: string, expanded: boolean) {
  if (expansionState[taskId] === expanded) return;
  emit({ ...expansionState, [taskId]: expanded });
}

export function toggleTaskExpanded(taskId: string) {
  setTaskExpanded(taskId, expansionState[taskId] !== true);
}

/** Collapse one DevBox's loaded tasks in a single update, retaining explicit choices. */
export function collapseTasks(taskIds: readonly string[]) {
  const next = { ...expansionState };
  let changed = false;
  for (const taskId of taskIds) {
    if (next[taskId] === false) continue;
    next[taskId] = false;
    changed = true;
  }
  if (changed) emit(next);
}

/** Auto-reveal a newly selected task without overriding an explicit user choice. */
export function revealUnseenTask(taskId: string) {
  if (Object.prototype.hasOwnProperty.call(expansionState, taskId)) return;
  setTaskExpanded(taskId, true);
}
