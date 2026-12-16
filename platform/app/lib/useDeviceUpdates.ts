'use client';

import { App } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceUpdate } from '@/module/agents/update-flow';
import type { RunningTaskForUpdate } from '@/module/tasks/registry';
import { deviceUpdateConfirmation } from '../components/DeviceUpdateConfirmation';
import { withBase } from './basePath';
import { isUpdatePending, updateFeedback } from './deviceUpdate';

type Machine = { agent_id: string; name?: string | null; hostname?: string | null; access_role?: 'owner' | 'shared' };
type UpdateResult = DeviceUpdate | { outcome: 'unknown'; error: string };
const machineName = (agent: Machine) => agent.name ?? agent.hostname ?? agent.agent_id.slice(0, 8);

async function checkRunningTasks(targets: Machine[], signal: AbortSignal) {
  const response = await fetch(withBase('/api/tasks/running-chats?forUpdate=1'), {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  const body = await response.json();
  if (!response.ok || body?.ok !== true || !Array.isArray(body.tasks)) throw new Error('无法获取运行中的任务');
  const byMachine = new Map<string, RunningTaskForUpdate[]>();
  for (const task of body.tasks as RunningTaskForUpdate[]) {
    if (typeof task?.agent_id !== 'string' || !task.agent_id || typeof task.task_id !== 'string' || !task.task_id
      || typeof task.task_name !== 'string' || !Number.isSafeInteger(Number(task.chat_count)) || task.chat_count < 1) {
      throw new Error('无效的运行任务');
    }
    const tasks = byMachine.get(task.agent_id) ?? [];
    tasks.push(task);
    byMachine.set(task.agent_id, tasks);
  }
  return targets.flatMap(agent => {
    const tasks = byMachine.get(agent.agent_id);
    return tasks ? [{ id: agent.agent_id, name: machineName(agent), tasks }] : [];
  });
}

const wait = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 3_000);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
});

// Keep updates above the picker/detail so switching machines and opening the mobile picker
// cannot restart an update, replay its toast, or lose a batch machine's progress.
export function useDeviceUpdates(agents: Machine[]) {
  const { message, modal } = App.useApp();
  const [updates, setUpdates] = useState<Record<string, DeviceUpdate | undefined>>({});
  const [submitting, setSubmitting] = useState<Record<string, boolean>>({});
  const [succeeded, setSucceeded] = useState<Record<string, boolean>>({});
  const [updatingAll, setUpdatingAll] = useState(false);
  const preflight = useRef<AbortController | null>(null);
  const observed = useRef<Record<string, DeviceUpdate | undefined>>({});
  const running = useRef(new Set<string>());
  const notified = useRef(new Set<string>());
  const generations = useRef<Record<string, number>>({});
  const controllers = useRef(new Set<AbortController>());
  const flashTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mounted = useRef(true);
  const ownerIds = JSON.stringify(agents.filter(agent => agent.access_role !== 'shared').map(agent => agent.agent_id).sort());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      preflight.current?.abort();
      controllers.current.forEach(controller => controller.abort());
      flashTimers.current.forEach(clearTimeout);
    };
  }, []);

  const accept = useCallback((next: DeviceUpdate, animate: boolean) => {
    const previous = observed.current[next.agentId];
    observed.current[next.agentId] = next;
    setUpdates(current => ({ ...current, [next.agentId]: next }));
    if (animate && next.stage === 'done' && next.outcome === 'success'
      && (previous?.actionId !== next.actionId || previous.stage !== 'done')) {
      clearTimeout(flashTimers.current.get(next.agentId));
      setSucceeded(current => ({ ...current, [next.agentId]: true }));
      flashTimers.current.set(next.agentId, setTimeout(() => {
        setSucceeded(current => ({ ...current, [next.agentId]: false }));
        flashTimers.current.delete(next.agentId);
      }, 1_600));
    }
  }, []);

  const notify = useCallback((update: DeviceUpdate) => {
    if (notified.current.has(update.actionId)) return;
    notified.current.add(update.actionId);
    const feedback = updateFeedback(update);
    void message[feedback.type](feedback.content);
  }, [message]);

  // Discover durable updates on entry, then poll only machines with an unfinished job.
  // Completed historical jobs never flash green or replay a notification.
  useEffect(() => {
    let disposed = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const controller = new AbortController();
    const check = async (agentId: string) => {
      const generation = generations.current[agentId];
      const localRequest = running.current.has(agentId);
      let retry = localRequest;
      let delay = 5_000;
      if (!localRequest) {
        try {
          const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/update`), {
            cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
          });
          const body = await response.json();
          if (disposed) return;
          if (generation !== generations.current[agentId] || running.current.has(agentId)) retry = true;
          else if (response.ok && body.ok) {
            const next = body.update as DeviceUpdate | null;
            if (next) {
              const previous = observed.current[agentId];
              const tracked = previous?.actionId === next.actionId && isUpdatePending(previous);
              accept(next, tracked);
              if (tracked && !isUpdatePending(next)) notify(next);
              retry = isUpdatePending(next) || next.stage === 'unknown';
              if (next.stage === 'unknown') delay = 60_000;
            }
          } else retry = response.status >= 500;
        } catch { retry = true; /* A network interruption cannot settle a durable update. */ }
      }
      if (!disposed && retry) {
        const timer = setTimeout(() => { timers.delete(timer); void check(agentId); }, delay);
        timers.add(timer);
      }
    };
    for (const agentId of JSON.parse(ownerIds) as string[]) void check(agentId);
    return () => { disposed = true; controller.abort(); timers.forEach(clearTimeout); };
  }, [accept, notify, ownerIds]);

  const dispatch = useCallback(async (agentId: string): Promise<UpdateResult> => {
    if (running.current.has(agentId)) throw new Error('该机器正在更新');
    running.current.add(agentId);
    generations.current[agentId] = (generations.current[agentId] ?? 0) + 1;
    clearTimeout(flashTimers.current.get(agentId));
    setSucceeded(current => ({ ...current, [agentId]: false }));
    setSubmitting(current => ({ ...current, [agentId]: true }));
    setUpdates(current => ({ ...current, [agentId]: undefined }));
    const controller = new AbortController();
    controllers.current.add(controller);
    const signal = controller.signal;
    try {
      const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'update-agent' }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      const json = await response.json();
      const body = json.body ?? json;
      if (!response.ok || !body?.ok) throw new Error(body?.error || json.error || `HTTP ${response.status}`);
      if (signal.aborted || !mounted.current) throw signal.reason || new Error('页面已关闭');
      const accepted = body.result?.update as DeviceUpdate | undefined;
      if (!accepted) return { outcome: 'unknown', error: '更新请求已提交，尚未确认整机更新结果' };
      let update: DeviceUpdate = accepted;
      const actionId = update.actionId;
      const deadline = Date.now() + 60 * 60_000;
      const uncertain = (error: string) => {
        const next: DeviceUpdate = { ...update, stage: 'unknown', error };
        if (mounted.current && !signal.aborted) accept(next, false);
        return next;
      };
      while (!signal.aborted && mounted.current) {
        accept(update, true);
        if (!isUpdatePending(update)) return update;
        if (Date.now() >= deadline) break;
        await wait(signal);
        try {
          const reply = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/update?actionId=${encodeURIComponent(actionId)}`), {
            cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          });
          const current = await reply.json();
          if ([401, 403, 404].includes(reply.status)) return uncertain(current.error || '更新状态暂不可访问，请重新登录后查看');
          if (reply.ok && current.ok && current.update) update = current.update as DeviceUpdate;
        } catch { if (signal.aborted) throw signal.reason; }
      }
      return uncertain('更新仍在后台进行，尚未确认结果');
    } finally {
      controllers.current.delete(controller);
      running.current.delete(agentId);
      if (mounted.current) setSubmitting(current => ({ ...current, [agentId]: false }));
    }
  }, [accept]);

  const updateAgent = useCallback(async (agentId: string) => {
    if (running.current.has(agentId)) return;
    if (preflight.current) {
      void message.warning('正在检查批量更新，请稍候');
      return;
    }
    try {
      const result = await dispatch(agentId);
      if (!mounted.current) return;
      if ('actionId' in result) notify(result);
      else void message.warning(result.error || '更新结果尚未确认');
    } catch (error) {
      if (mounted.current) void message.error(`更新失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }, [dispatch, message, notify]);

  const updateAllAgents = useCallback(async () => {
    if (preflight.current || running.current.size > 0) return;
    const targets = agents.filter(agent => agent.access_role !== 'shared');
    if (!targets.length) return;
    const controller = new AbortController();
    preflight.current = controller;
    setUpdatingAll(true);
    try {
      const affected = await checkRunningTasks(targets, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      if (!affected) {
        void message.error('无法检查运行中的任务，未开始更新。请稍后重试。');
        return;
      }
      if (affected.length) {
        const dialog = modal.confirm(deviceUpdateConfirmation(affected, targets.length));
        controller.signal.addEventListener('abort', () => dialog.destroy(), { once: true });
        const confirmed = await dialog;
        if (!confirmed || controller.signal.aborted) return;
      }
      // From here the existing per-machine guards own the updates.
      preflight.current = null;
      const results = await Promise.allSettled(targets.map(agent => dispatch(agent.agent_id)));
      if (!mounted.current) return;
      const counts = { success: 0, 'needs-action': 0, 'partial-failure': 0, failed: 0, unknown: 0 };
      const details: string[] = [];
      for (const [index, result] of results.entries()) {
        const target = targets[index];
        const name = machineName(target);
        if (result.status === 'rejected') {
          counts.failed++;
          details.push(`${name}：${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
        } else {
          const outcome = 'stage' in result.value && result.value.stage === 'failed' ? 'failed' : result.value.outcome;
          if (outcome && outcome in counts) counts[outcome as keyof typeof counts]++;
          else counts.unknown++;
          if (outcome !== 'success') details.push(`${name}：${'actionId' in result.value ? updateFeedback(result.value).content : result.value.error}`);
          if ('actionId' in result.value) notified.current.add(result.value.actionId);
        }
      }
      const summary = `批量更新：完成 ${counts.success} 台，待信任 ${counts['needs-action']} 台，插件部分失败 ${counts['partial-failure']} 台，失败 ${counts.failed} 台，待确认 ${counts.unknown} 台`;
      const content = details.length ? `${summary}；${details.join('；')}` : summary;
      if (counts.success === targets.length) void message.success(content);
      else if (counts.failed === targets.length) void message.error(content);
      else void message.warning(content);
    } finally {
      preflight.current = null;
      if (mounted.current) setUpdatingAll(false);
    }
  }, [agents, dispatch, message, modal]);

  const updating: Record<string, boolean> = {};
  for (const agent of agents) updating[agent.agent_id] = Boolean(submitting[agent.agent_id] || isUpdatePending(updates[agent.agent_id]));
  return { updates, updating, succeeded, updatingAll, updateAgent, updateAllAgents };
}
