'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { App } from 'antd';
import { withBase } from './lib/basePath';

export function useClaudeEffort(chatId: string, cwdPath: string) {
  const { message } = App.useApp();
  const context = useMemo(() => ({ revision: 0, saving: false, active: true }), [chatId, cwdPath]);
  const [snapshot, setState] = useState({ context, effort: 'default', efforts: [] as string[], saving: false });
  const current = snapshot.context === context
    ? snapshot : { context, effort: 'default', efforts: [] as string[], saving: false };
  useEffect(() => {
    context.active = true;
    return () => { context.active = false; };
  }, [context]);
  const hydrate = useCallback((data: { currentEffort?: unknown; efforts?: unknown }, revision: number) => {
    if (!context.active || context.saving || context.revision !== revision) return;
    const efforts = Array.isArray(data.efforts)
      ? [...new Set(data.efforts.filter((value): value is string => typeof value === 'string' && value !== 'default' && Boolean(value)))]
      : [];
    setState({ context, effort: typeof data.currentEffort === 'string' ? data.currentEffort : 'default', efforts, saving: false });
  }, [context]);

  const save = useCallback(async (effort: string) => {
    if (context.saving || !context.active) return false;
    if (effort !== 'default' && !current.efforts.includes(effort)) {
      message.error('当前开发机不支持此推理强度，请更新 Agent 和 Claude Code 后重试');
      return false;
    }
    context.saving = true;
    context.revision++;
    setState({ ...current, saving: true });
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/command`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'effort', args: { effort }, cwdPath }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || 'Claude 推理强度切换失败');
      if (typeof result.result?.effort !== 'string') throw new Error('服务端未返回有效的推理强度');
      if (!context.active) return false;
      setState({ ...current, effort: result.result.effort, saving: false });
      message.success(`Claude 推理强度已选择 ${result.result.effort === 'default' ? '默认' : result.result.effort}，下轮生效`);
      return true;
    } catch (error) {
      if (context.active) message.error(error instanceof Error ? error.message : 'Claude 推理强度切换失败');
      return false;
    } finally {
      context.saving = false;
      context.revision++;
      if (context.active) setState((value) => value.context === context ? { ...value, saving: false } : value);
    }
  }, [chatId, context, current, cwdPath, message]);

  return { ...current, context, hydrate, save };
}
