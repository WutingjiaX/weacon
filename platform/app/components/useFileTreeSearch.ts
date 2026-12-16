'use client';

import { useEffect, useRef, useState } from 'react';
import { withBase } from '../lib/basePath';
import { mergeSearchEntries, searchEntriesAtScope, type SearchEntry } from './fileTreeSearchModel';
interface SearchResult {
  entries: SearchEntry[];
  matched?: number;
  total?: number;
  nextCursor?: string;
  truncated?: boolean;
  scanTruncated?: boolean;
  searchVersion?: number;
  exhaustive?: boolean;
}
export interface SearchOptions {
  fuzzy: boolean;
  matchPath: boolean;
  scope: string;
  exclude: string;
}
export const defaultSearchOptions: SearchOptions = {
  fuzzy: true, matchPath: false, scope: '', exclude: '.git,node_modules',
};

export function useFileTreeSearch(taskId: string, query: string, options: SearchOptions, revision: string) {
  const [state, setState] = useState<{ key: string; result: SearchResult; query: string; options: SearchOptions } | null>(null);
  const [pending, setPending] = useState(false);
  const [errorState, setError] = useState<{ key: string; message: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const cache = useRef(new Map<string, { expires: number; result: SearchResult }>());
  const normalizedQuery = query.trim();
  const key = JSON.stringify([taskId, normalizedQuery, options, revision, retry]);
  const active = normalizedQuery.length > 0;
  const error = errorState?.key === key ? errorState.message : null;

  useEffect(() => {
    if (!normalizedQuery) { setState(null); setPending(false); setError(null); return; }
    let cancelled = false;
    let completed = false;
    let actionId: string | undefined;
    const controller = new AbortController();
    const url = withBase(`/api/tasks/${encodeURIComponent(taskId)}/files`);
    const cancelRemote = () => {
      if (actionId && !completed) void fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cancelActionId: actionId }), keepalive: true,
      }).catch(() => undefined);
    };
    const cached = cache.current.get(key);
    if (cached && cached.expires > Date.now()) {
      setState({ key, result: cached.result, query: normalizedQuery, options });
      setPending(false);
      setError(null);
      return;
    }
    setPending(true);
    setError(null);
    const timer = window.setTimeout(() => {
      void (async () => {
        const fetchPage = async (cursor: string): Promise<SearchResult> => {
          const timeout = window.setTimeout(() => controller.abort(), 80_000);
          actionId = undefined;
          completed = false;
          try {
            // Keep the start response alive on query changes so its action can be cancelled.
            const response = await fetch(url, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ query: normalizedQuery, path: options.scope, fuzzy: options.fuzzy,
                matchPath: options.matchPath, exclude: options.exclude.split(',').map((part) => part.trim()).filter(Boolean),
                cursor, cacheVersion: revision }),
              signal: AbortSignal.timeout(20_000),
            });
            const started = await response.json() as { ok?: boolean; actionId?: string; error?: string };
            actionId = started.actionId;
            if (cancelled || controller.signal.aborted) { cancelRemote(); throw new Error('文件检索已取消'); }
            if (!response.ok || !started.ok || !actionId) throw new Error(started.error || '文件检索启动失败');
            const deadline = Date.now() + 60_000;
            while (!cancelled && Date.now() < deadline) {
              await new Promise((resolve) => window.setTimeout(resolve, 250));
              if (cancelled) throw new Error('文件检索已取消');
              const response = await fetch(`${url}?${new URLSearchParams({ operation: 'search-status', actionId })}`, {
                cache: 'no-store', signal: controller.signal,
              });
              const status = await response.json() as { ok?: boolean; status?: string; result?: SearchResult; error?: string };
              if (!response.ok || !status.ok) throw new Error(status.error || '文件检索状态读取失败');
              if (status.status === 'failed') { completed = true; throw new Error(status.error || '文件检索失败'); }
              if (status.status !== 'done') continue;
              completed = true;
              if (!status.result) throw new Error('文件检索结果缺失');
              return { ...status.result, entries: searchEntriesAtScope(status.result.entries ?? [], options.scope) };
            }
            throw new Error('文件检索超时，请重试');
          } finally { window.clearTimeout(timeout); }
        };
        try {
          let cursor = '';
          let entries: SearchEntry[] = [];
          const cursors = new Set<string>();
          do {
            const result = await fetchPage(cursor);
            if (cancelled) return;
            if (result.scanTruncated || (result.scanTruncated === undefined && result.exhaustive !== true) || (result.truncated && !result.nextCursor)) {
              throw new Error('工作区未完整搜索，请更新开发机 weacon-agent 后重试');
            }
            entries = mergeSearchEntries(entries, result.entries);
            cursor = result.nextCursor ?? '';
            if (cursor) {
              if (cursors.has(cursor)) throw new Error('搜索分页未能继续，请重试');
              cursors.add(cursor);
              continue;
            }
            const complete = { ...result, entries, matched: entries.filter((entry) => entry.match).length, truncated: false };
            setState({ key, result: complete, query: normalizedQuery, options });
            cache.current.set(key, { expires: Date.now() + 15_000, result: complete });
            while (cache.current.size > 12) cache.current.delete(cache.current.keys().next().value!);
          } while (cursor);
        } catch (error) {
          if (!cancelled) setError({ key, message: error instanceof Error ? error.message : '文件检索失败' });
        } finally {
          if (!cancelled) { cancelRemote(); setPending(false); }
        }
      })();
    }, 250);
    return () => { cancelled = true; controller.abort(); window.clearTimeout(timer); cancelRemote(); };
  }, [key]); // key includes every request option and task/revision boundary.

  const loading = active && (pending || (!error && state?.key !== key));
  const result = state?.result;
  return {
    active, loading, error, result, resultKey: state?.key,
    resultQuery: state?.query ?? '', resultOptions: state?.options ?? options,
    stale: active && state?.key !== key,
    retry: () => setRetry((value) => value + 1),
  };
}
