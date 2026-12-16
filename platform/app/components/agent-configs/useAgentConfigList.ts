import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentConfigSummary } from '../../../module/agent-configs/types';
import { withBase } from '../../lib/basePath';

interface AgentConfigList {
  api: string | null;
  entries: AgentConfigSummary[];
  loading: boolean;
  error: string | null;
  accessDenied: boolean;
}

const EMPTY: AgentConfigList = { api: null, entries: [], loading: false, error: null, accessDenied: false };

export function useAgentConfigList(api: string | null) {
  const [state, setState] = useState<AgentConfigList>(EMPTY);
  const [revision, setRevision] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const retry = useCallback(() => {
    pending.current?.abort();
    setRevision((current) => current + 1);
  }, []);

  useEffect(() => {
    if (!api) {
      setState(EMPTY);
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setState((current) => ({ ...(current.api === api ? current : EMPTY), api, loading: true, error: null }));
    void (async () => {
      let accessDenied = false;
      try {
        const response = await fetch(withBase(`${api}?view=summary`), { cache: 'no-store', signal: controller.signal });
        accessDenied = [401, 403, 404].includes(response.status);
        const body = await response.json() as { ok?: boolean; agents?: AgentConfigSummary[]; error?: string; code?: string };
        accessDenied ||= body.code === 'TEAM_ARCHIVED';
        if (!response.ok || !body.ok) throw new Error(body.error || '加载 Agent 列表失败');
        if (!controller.signal.aborted) {
          setState({ api, entries: body.agents ?? [], loading: false, error: null, accessDenied: false });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setState((current) => ({
            api, entries: accessDenied ? [] : current.entries, loading: false, accessDenied: accessDenied || current.accessDenied,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
      } finally {
        if (pending.current === controller) pending.current = null;
      }
    })();
    return () => controller.abort();
  }, [api, revision]);

  const update = useCallback((id: number, summary: AgentConfigSummary | null) => {
    // A read started before the mutation can contain an older row or a deleted Agent.
    if (pending.current && !pending.current.signal.aborted) retry();
    setState((current) => {
      if (current.api !== api || current.accessDenied) return current;
      const entries = summary
        ? current.entries.some((agent) => agent.id === id)
          ? current.entries.map((agent) => agent.id === id ? summary : agent)
          : [summary, ...current.entries]
        : current.entries.filter((agent) => agent.id !== id);
      return { ...current, entries };
    });
  }, [api, retry]);

  const current = state.api === api ? state : { ...EMPTY, loading: Boolean(api) };
  return { ...current, retry, update };
}
