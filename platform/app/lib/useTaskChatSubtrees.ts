'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SerializedRefresh } from './serializedRefresh';

export interface TaskChatSubtree<T> {
  rows?: T[];
  loading: boolean;
  error: string | null;
}

type ChatUpdate<T> = (chat: T) => T;
type BranchesByTask<T> = Readonly<Record<string, Readonly<Record<string, TaskChatSubtree<T> | undefined>> | undefined>>;

interface Branch<T> {
  taskId: string;
  rootId: string;
  request?: SerializedRefresh<T[] | undefined>;
  snapshot: TaskChatSubtree<T>;
  pending?: Promise<T[] | undefined>;
  updates?: Map<string, ChatUpdate<T>[]>;
}

const emptyBranches = {};
const branchKey = (taskId: string, rootId: string) => JSON.stringify([taskId, rootId]);
export const TASK_CHAT_SUBTREE_POLL_MS = 30_000;

/** Read full snapshots on demand and refresh them while the expanded root remains visible. */
export function useTaskChatSubtrees<T extends { chat_id: string }>({ load, scopeKey }: {
  load: (taskId: string, rootId: string, signal: AbortSignal) => Promise<T[]>;
  scopeKey: string;
}) {
  const latestLoad = useRef(load);
  latestLoad.current = load;
  const branches = useMemo(() => new Map<string, Branch<T>>(), [scopeKey]);
  const timers = useMemo(() => new Map<string, number>(), [branches]);
  const active = useRef<typeof branches | null>(null);
  const [snapshot, setSnapshot] = useState<{ branches: typeof branches; byTask: BranchesByTask<T> } | null>(null);

  useEffect(() => {
    active.current = branches;
    return () => {
      active.current = null;
      for (const timer of timers.values()) window.clearInterval(timer);
      for (const branch of branches.values()) branch.request?.dispose();
      timers.clear();
      branches.clear();
    };
  }, [branches, timers]);

  const publish = useCallback((taskId: string, rootId: string, branch?: TaskChatSubtree<T>) => {
    setSnapshot((current) => {
      const byTask = current?.branches === branches ? current.byTask : emptyBranches as BranchesByTask<T>;
      const byRoot = { ...byTask[taskId] };
      if (branch) byRoot[rootId] = branch;
      else delete byRoot[rootId];
      return { branches, byTask: { ...byTask, [taskId]: byRoot } };
    });
  }, [branches]);

  const loadSubtree = useCallback((taskId: string, rootId: string, { fresh = false, poll = false } = {}): Promise<T[] | undefined> => {
    if (active.current !== branches) return Promise.resolve(undefined);
    const key = branchKey(taskId, rootId);
    let branch = branches.get(key);
    if (!branch) {
      branch = { taskId, rootId, snapshot: { loading: false, error: null } };
      branches.set(key, branch);
    }
    if (!fresh) {
      if (branch.pending) return branch.pending;
      if (!poll && branch.snapshot.rows && !branch.snapshot.error) return Promise.resolve(branch.snapshot.rows);
    }

    if (!branch.request) {
      const entry = branch;
      branch.request = new SerializedRefresh(async (signal) => {
        const valid = () => !signal.aborted && active.current === branches && branches.get(key) === entry;
        const updates = new Map<string, ChatUpdate<T>[]>();
        entry.updates = updates;
        try {
          const rows = await latestLoad.current(taskId, rootId, signal);
          if (!valid()) return undefined;
          const updatedRows = updates.size ? rows.map((row) =>
            updates.get(row.chat_id)?.reduce((chat, update) => update(chat), row) ?? row) : rows;
          entry.snapshot = { rows: updatedRows, loading: false, error: null };
          publish(taskId, rootId, entry.snapshot);
          return updatedRows;
        } catch (error) {
          if (!valid()) return undefined;
          entry.snapshot = { ...entry.snapshot, loading: false,
            error: error instanceof Error ? error.message : '子对话加载失败' };
          publish(taskId, rootId, entry.snapshot);
          throw error;
        } finally {
          // A collapsed branch can be reopened while an aborted request is settling.
          if (entry.updates === updates) entry.updates = undefined;
        }
      });
    }
    const request = branch.request.refresh(fresh);
    if (branch.pending !== request) {
      const activeBranch = branch;
      branch.pending = request;
      if (!poll || !branch.snapshot.rows) {
        branch.snapshot = { ...branch.snapshot, loading: true, error: null };
        publish(taskId, rootId, branch.snapshot);
      }
      const finish = () => { if (activeBranch.pending === request) activeBranch.pending = undefined; };
      void request.then(finish, finish);
    }
    return request;
  }, [branches, publish]);

  const startSubtreePolling = useCallback((taskId: string, rootId: string) => {
    if (active.current !== branches) return;
    const key = branchKey(taskId, rootId);
    if (timers.has(key)) return;
    const poll = () => {
      if (timers.get(key) === timer) void loadSubtree(taskId, rootId, { poll: true }).catch(() => {});
    };
    const timer = window.setInterval(poll, TASK_CHAT_SUBTREE_POLL_MS);
    timers.set(key, timer);
    const branch = branches.get(key);
    if (!branch?.pending && !branch?.snapshot.rows && !branch?.snapshot.error) poll();
  }, [branches, loadSubtree, timers]);

  const stopSubtree = useCallback((taskId: string, rootId: string) => {
    const key = branchKey(taskId, rootId);
    const timer = timers.get(key);
    if (timer !== undefined) window.clearInterval(timer);
    timers.delete(key);
    const branch = branches.get(key);
    if (!branch?.request) return;
    branch.request.dispose();
    branch.request = undefined;
    branch.pending = undefined;
    branch.updates = undefined;
    if (branch.snapshot.loading && active.current === branches) {
      branch.snapshot = { ...branch.snapshot, loading: false };
      publish(taskId, rootId, branch.snapshot);
    }
  }, [branches, publish, timers]);

  const discardSubtree = useCallback((taskId: string, rootId: string) => {
    if (active.current !== branches) return;
    stopSubtree(taskId, rootId);
    const key = branchKey(taskId, rootId);
    if (branches.delete(key)) publish(taskId, rootId);
  }, [branches, publish, stopSubtree]);

  const updateChat = useCallback((chatId: string, update: ChatUpdate<T>) => {
    if (active.current !== branches) return;
    for (const branch of branches.values()) {
      if (branch.updates) {
        const updates = branch.updates.get(chatId) ?? [];
        updates.push(update);
        branch.updates.set(chatId, updates);
      }
      const rows = branch.snapshot.rows;
      const index = rows?.findIndex((chat) => chat.chat_id === chatId) ?? -1;
      if (index < 0 || !rows) continue;
      const updated = [...rows];
      updated[index] = update(rows[index]);
      branch.snapshot = { ...branch.snapshot, rows: updated };
      publish(branch.taskId, branch.rootId, branch.snapshot);
    }
  }, [branches, publish]);

  return {
    branchesByTask: snapshot?.branches === branches ? snapshot.byTask : emptyBranches as BranchesByTask<T>,
    loadSubtree, startSubtreePolling, stopSubtree, discardSubtree, updateChat,
  };
}
