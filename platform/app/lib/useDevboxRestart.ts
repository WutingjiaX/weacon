'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { App } from 'antd';
import { withBase } from './basePath';

interface RestartState {
  actionId: string;
  status: 'restarting' | 'reconnecting' | 'done' | 'failed' | 'unknown';
  error: string | null;
  updateCodex?: boolean;
  codexVersion?: string;
  codexNotInstalled?: boolean;
  codexUpdateUnsupported?: boolean;
}

export function useDevboxRestart(agentId: string, manageable: boolean, activeChats: string[] = []) {
  const { message, modal } = App.useApp();
  const [restart, setRestart] = useState<RestartState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [recovery, setRecovery] = useState<{ baselineActionId: string | null; baselineKnown: boolean } | null>(null);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const observed = useRef<RestartState | null | undefined>(undefined);

  const accept = useCallback((next: RestartState | null) => {
    const previous = observed.current;
    if (next && previous?.actionId === next.actionId && previous.status !== next.status) {
      if (next.status === 'done') {
        if (next.codexUpdateUnsupported) message.warning('DevBox 已重启，当前 Weacon Agent/CLI 版本不支持检查 Codex 更新');
        else if (next.codexVersion) message.success(`DevBox 已重新建联，Codex app-server ${next.codexVersion} 已验证`);
        else if (next.codexNotInstalled) message.success('DevBox 已重新建联，未检测到 Codex，已跳过更新');
        else message.success('DevBox 重启成功，已重新建联');
      }
      if (next.status === 'failed') message.error(next.error || 'DevBox 重启失败');
      if (next.status === 'unknown') message.warning('暂未确认重启结果，请使用 Reconnect 检查开发机');
    }
    observed.current = next;
    setRestart(next);
  }, [message]);

  const load = useCallback(async (actionId?: string, acceptResult = true) => {
    const currentGeneration = generation.current;
    const query = actionId ? `?actionId=${encodeURIComponent(actionId)}` : '';
    const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/restart${query}`), {
      cache: 'no-store', signal: AbortSignal.timeout(8_000),
    });
    const body = await response.json();
    if (currentGeneration !== generation.current) return undefined;
    if (!response.ok || !body.ok) throw new Error(body.error || '查询重启状态失败');
    const next = body.restart as RestartState | null;
    if (acceptResult) accept(next);
    return next;
  }, [accept, agentId]);

  useEffect(() => {
    generation.current += 1;
    observed.current = undefined;
    setRestart(null);
    setRecovery(null);
    inFlight.current = false;
    setSubmitting(false);
    if (manageable) void load().catch(() => { /* A later visit can retry the initial read. */ });
    return () => { generation.current += 1; };
  }, [load, manageable]);

  const actionId = restart?.actionId;
  const status = restart?.status;
  useEffect(() => {
    if (!manageable || !actionId || status === 'done' || status === 'failed') return;
    let loading = false;
    const timer = setInterval(() => {
      if (loading || inFlight.current) return;
      loading = true;
      void load(actionId).catch(() => { /* Keep the last known state during network interruptions. */ })
        .finally(() => { loading = false; });
    }, status === 'unknown' ? 60_000 : 5_000);
    return () => { clearInterval(timer); };
  }, [actionId, load, manageable, status]);

  useEffect(() => {
    if (!manageable || !recovery) return;
    const currentGeneration = generation.current;
    let disposed = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => !disposed && currentGeneration === generation.current;
    const check = async () => {
      try {
        const next = await load(undefined, false);
        if (!current()) return;
        // An old terminal record does not prove the uncertain POST was rejected.
        if (next && ((recovery.baselineKnown && next.actionId !== recovery.baselineActionId) || !['done', 'failed'].includes(next.status))) {
          accept(next);
          setRecovery(null);
          return;
        }
      } catch { /* Retry unknown submissions, including a failed recovery read. */ }
      if (!current()) return;
      attempts += 1;
      if (attempts >= 12) {
        setRecovery(null);
        message.warning('暂未确认重启是否已提交，请刷新开发机状态后再操作');
        return;
      }
      timer = setTimeout(() => { void check(); }, 5_000);
    };
    void check();
    return () => { disposed = true; if (timer) clearTimeout(timer); };
  }, [accept, load, manageable, message, recovery]);

  const submit = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const currentGeneration = ++generation.current;
    let needsRecovery = true;
    const baselineKnown = observed.current !== undefined;
    const baselineActionId = observed.current?.actionId ?? null;
    setRecovery(null);
    setSubmitting(true);
    try {
      const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'restart-agent', payload: { updateCodex: true } }), signal: AbortSignal.timeout(25_000),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) {
        if (response.status < 500) needsRecovery = false;
        throw new Error(body.error || '提交重启请求失败');
      }
      if (currentGeneration !== generation.current) return;
      needsRecovery = false;
      accept(body.restart);
      if (body.restart.status === 'failed') message.error(body.restart.error || '重启请求被拒绝');
    } catch (error) {
      if (currentGeneration === generation.current) message.error(error instanceof Error ? error.message : String(error));
    } finally {
      if (currentGeneration === generation.current) {
        inFlight.current = false;
        setSubmitting(false);
        // The POST may have reached Platform even if its response was lost.
        if (needsRecovery) setRecovery({ baselineActionId, baselineKnown });
      }
    }
  }, [accept, agentId, message]);

  const start = () => {
    if (activeChats.length > 0) {
      const currentGeneration = generation.current;
      modal.confirm({
        title: '重启 DevBox？',
        content: `将检查 Codex 更新。当前有 ${activeChats.length} 个运行中的对话，重启会中断对话和终端。`,
        okText: '重启', cancelText: '取消',
        onOk: () => { if (currentGeneration === generation.current) return submit(); },
      });
    } else void submit();
  };
  const pending = restart !== null && !['done', 'failed'].includes(restart.status);
  return { restart, start,
    pending: pending || submitting || recovery !== null, loading: submitting || recovery !== null || (pending && restart?.status !== 'unknown') };
}
