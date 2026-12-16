'use client';

import { useCallback, useRef, useState } from 'react';
import type { LocalTreeLayerPage } from '@/module/local-chats/types';
import { withBase } from '../lib/basePath';
import { useKeyedPollingRefresh } from '../lib/useKeyedPollingRefresh';

/** Passing null or unmounting cancels pagination and polling for the layer. */
export function useLocalTreeLayer<T>(params: Record<string, string> | null) {
  const queryKey = params ? new URLSearchParams({ ...params, limit: '100' }).toString() : null;
  const activeKey = useRef(queryKey);
  activeKey.current = queryKey;
  const [snapshot, setSnapshot] = useState<{ key: string; items: T[]; error: string | null } | null>(null);
  const layer = snapshot?.key === queryKey ? snapshot : null;
  if (snapshot && !layer) setSnapshot(null);
  const refreshLayer = useKeyedPollingRefresh(queryKey ? [queryKey] : [], async (key, signal) => {
    try {
      const all: T[] = [];
      const cursors = new Set<string>();
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams(key);
        if (cursor) query.set('after', cursor);
        const response = await fetch(withBase(`/api/tasks/local-tree?${query}`), { cache: 'no-store', signal });
        const body = await response.json() as LocalTreeLayerPage<T> & { ok: boolean; error?: string };
        if (!response.ok || !body.ok) throw new Error(body.error || '本地对话加载失败');
        all.push(...body.items);
        cursor = body.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error('本地对话分页状态异常，请重试');
        if (cursor) cursors.add(cursor);
      } while (cursor && !signal.aborted);
      if (signal.aborted || activeKey.current !== key) return;
      setSnapshot({ key, items: all, error: null });
    } catch (failure) {
      if (signal.aborted || activeKey.current !== key) return;
      setSnapshot((current) => ({
        key,
        items: current?.key === key ? current.items : [],
        error: failure instanceof Error ? failure.message : '本地对话加载失败',
      }));
    }
  });
  const refresh = useCallback(() => queryKey && activeKey.current === queryKey
    ? refreshLayer(queryKey) : Promise.resolve(undefined), [queryKey, refreshLayer]);
  return {
    items: layer?.items ?? [],
    loading: queryKey !== null && !layer,
    error: layer?.error ?? null,
    refresh,
  };
}
