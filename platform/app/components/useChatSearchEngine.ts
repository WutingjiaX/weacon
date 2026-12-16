'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChatSearchWorkerClient, type SearchWorkerResponse } from '../lib/chatSearchWorkerClient';
import { projectChatSearchItems, type SearchListItem } from '../lib/chatSearchProjection';
import type { ChatSearchMode, ChatSearchSource } from '../lib/chatSearch';

export function useChatSearchEngine({ chatId, open, items, query, mode, sources }: {
  chatId: string; open: boolean; items?: SearchListItem[]; query: string; mode: ChatSearchMode; sources: ReadonlySet<ChatSearchSource>;
}) {
  const projection = useMemo(() => projectChatSearchItems(items ?? []), [items]);
  const enabled = open && query.trim().length > 0 && sources.size > 0;
  const key = JSON.stringify([chatId, query, mode, [...sources].sort()]);
  const currentKey = useRef(key);
  currentKey.current = key;
  const clientRef = useRef<ChatSearchWorkerClient | null>(null);
  const startupFailure = useRef<string | null>(null);
  const [snapshot, setSnapshot] = useState<SearchWorkerResponse>({ id: 0, key: '', results: [] });

  useEffect(() => {
    if (!enabled) { setSnapshot({ id: 0, key: '', results: [] }); return; }
    startupFailure.current = null;
    let client: ChatSearchWorkerClient | null = null;
    try {
      const worker = new Worker(new URL('../lib/chatSearch.worker.ts', import.meta.url), { type: 'module' });
      client = new ChatSearchWorkerClient(worker, (response) => {
        if (currentKey.current === response.key) setSnapshot(response);
      });
      clientRef.current = client;
      worker.onmessage = (event: MessageEvent<SearchWorkerResponse>) => client?.onMessage(event.data);
      worker.onerror = (event) => { event.preventDefault(); client?.fail('搜索服务暂不可用，请关闭搜索后重试'); };
      worker.onmessageerror = () => client?.fail('搜索结果读取失败，请关闭搜索后重试');
    } catch {
      startupFailure.current = '搜索服务暂不可用，请关闭搜索后重试';
      setSnapshot({ id: 0, key: currentKey.current, results: [], error: startupFailure.current });
    }
    return () => { client?.dispose(); clientRef.current = null; };
  }, [enabled, chatId]);

  useEffect(() => {
    if (enabled) clientRef.current?.submit({ key, items: projection.items, query, mode, sources: [...sources] });
    if (enabled && startupFailure.current) setSnapshot({ id: 0, key, results: [], error: startupFailure.current });
  }, [enabled, key, projection.items, query, mode, sources]);

  const results = useMemo(() => enabled && snapshot.key === key
    ? snapshot.results.filter((hit) => projection.targets.has(hit.id)) : [], [enabled, snapshot, key, projection.targets]);
  return {
    results,
    targets: projection.targets,
    busy: enabled && snapshot.key !== key,
    error: enabled && snapshot.key === key ? snapshot.error : undefined,
  };
}
