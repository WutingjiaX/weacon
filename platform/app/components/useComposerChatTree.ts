'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  agentNodes, currentTreePath, loadChatTreeChildren, treeJson,
  type ChatTreeContext, type ChatTreeLayer, type ChatTreeMention, type ChatTreeNode, type TreeAgent,
} from '../lib/composerChatTree';

export interface ComposerTreeRow {
  key: string; label: string; depth: number; node?: ChatTreeNode;
  status?: 'loading' | 'error' | 'empty' | 'more'; parentKey?: string; detail?: string;
}

export function useComposerChatTree(chatId: string, query: string) {
  const [context, setContext] = useState<ChatTreeContext>();
  const [roots, setRoots] = useState<ChatTreeNode[]>([]);
  const [rootError, setRootError] = useState('');
  const [revision, setRevision] = useState(0);
  const [searchRevision, setSearchRevision] = useState(0);
  const [layers, setLayers] = useState<Record<string, ChatTreeLayer>>({});
  const layerRef = useRef(layers);
  const requests = useRef(new Map<string, AbortController>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const [showAll, setShowAll] = useState(new Set<string>());
  const [active, setActive] = useState('');
  const activeRef = useRef(active);
  activeRef.current = active;
  const browseActive = useRef('');
  const focusVersion = useRef(0);
  const interacted = useRef(false);
  const initialized = useRef(false);
  const [search, setSearch] = useState<{ items: ChatTreeMention[]; loading?: boolean; error?: string; after?: string | null }>({ items: [] });
  const [searchCursor, setSearchCursor] = useState<string>();
  const searchIdentity = useRef('');

  const publish = useCallback((key: string, layer: ChatTreeLayer) => {
    layerRef.current = { ...layerRef.current, [key]: layer };
    setLayers(layerRef.current);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setRootError('');
    void Promise.all([
      treeJson<ChatTreeContext>(`/api/tasks/chat/${encodeURIComponent(chatId)}`, controller.signal),
      treeJson<{ agents: TreeAgent[] }>('/api/agents', controller.signal),
    ]).then(([source, body]) => {
      if (controller.signal.aborted) return;
      const nodes = agentNodes(body.agents, source);
      setContext(source);
      setRoots(nodes);
      if (!interacted.current) setExpanded(new Set(currentTreePath(source)));
      if (!nodes.some((node) => node.agentId === source.task.agent_id)) initialized.current = true;
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setRootError(error instanceof Error ? error.message : '开发机加载失败');
    });
    return () => controller.abort();
  }, [chatId, revision]);

  useEffect(() => () => { requests.current.forEach((controller) => controller.abort()); requests.current.clear(); }, []);

  const load = useCallback((node: ChatTreeNode, retry = false) => {
    if (!context || node.kind === 'chat' || requests.current.has(node.key) || !retry && layerRef.current[node.key]) return;
    const controller = new AbortController();
    requests.current.set(node.key, controller);
    publish(node.key, { items: [], loading: true });
    void loadChatTreeChildren(node, context, chatId, controller.signal).then((items) => {
      if (!controller.signal.aborted) publish(node.key, { items });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) publish(node.key, { items: [], error: error instanceof Error ? error.message : '加载失败' });
    }).finally(() => {
      if (requests.current.get(node.key) === controller) requests.current.delete(node.key);
    });
  }, [chatId, context, publish]);

  // Search never walks the tree. Abort unfinished browsing before searching,
  // retaining only completed layers so clearing the query can restore the view.
  useEffect(() => {
    if (!query) return;
    requests.current.forEach((controller) => controller.abort());
    requests.current.clear();
    layerRef.current = Object.fromEntries(Object.entries(layerRef.current).filter(([, layer]) => !layer.loading));
    setLayers(layerRef.current);
  }, [query]);

  useEffect(() => {
    if (!query) {
      if (searchIdentity.current) setActive(browseActive.current);
      searchIdentity.current = '';
      setSearchCursor(undefined);
      setSearch({ items: [] });
      return;
    }
    const controller = new AbortController();
    const sameQuery = searchIdentity.current === query;
    if (!searchIdentity.current) browseActive.current = activeRef.current;
    searchIdentity.current = query;
    const focusAtRequest = focusVersion.current;
    const after = sameQuery ? searchCursor : undefined;
    if (!sameQuery) setSearchCursor(undefined);
    setSearch((current) => ({ items: after ? current.items : [], loading: true }));
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ scope: 'tasks-tree', kinds: 'chat', q: query, ...(after ? { after } : {}) });
      void treeJson<{ items: ChatTreeMention[]; nextCursor: string | null }>(`/api/tasks/chat/${encodeURIComponent(chatId)}/mentions?${params}`, controller.signal)
        .then((body) => {
          if (controller.signal.aborted) return;
          setSearch((current) => ({ items: after ? [...current.items, ...body.items] : body.items, after: body.nextCursor }));
          if (!after && focusAtRequest === focusVersion.current) setActive(body.items.find((item) => item.enabled)?.id ?? '');
          else if (after && ['search-more', 'search-error'].includes(activeRef.current) && focusAtRequest === focusVersion.current) {
            setActive(body.items.find((item) => item.enabled)?.id ?? '');
          }
        }).catch((error: unknown) => {
          if (!controller.signal.aborted) setSearch((current) => ({ ...current, loading: false,
            error: error instanceof Error ? error.message : '搜索失败', after }));
        });
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [chatId, query, searchCursor, searchRevision]);

  const rows = useMemo(() => {
    const result: ComposerTreeRow[] = [];
    const append = (nodes: ChatTreeNode[], depth: number) => {
      for (const node of nodes) {
        result.push({ key: node.key, label: node.label, depth, node });
        if (node.kind === 'chat' || !expanded.has(node.key)) continue;
        const layer = layers[node.key];
        if (!layer || layer.loading) result.push({ key: `${node.key}/loading`, label: '正在加载…', depth: depth + 1, status: 'loading' });
        else if (layer.error) result.push({ key: `${node.key}/error`, label: '加载失败，重试', detail: layer.error, depth: depth + 1, status: 'error', parentKey: node.key });
        else if (!layer.items.length) result.push({ key: `${node.key}/empty`, label: '暂无可引用会话', depth: depth + 1, status: 'empty' });
        else {
          const limit = node.kind === 'task' || node.kind === 'branch' ? 8 : Infinity;
          append(showAll.has(node.key) ? layer.items : layer.items.slice(0, limit), depth + 1);
          if (layer.items.length > limit && !showAll.has(node.key)) result.push({ key: `${node.key}/more`,
            label: `展开全部 (${layer.items.length})`, depth: depth + 1, status: 'more', parentKey: node.key });
        }
      }
    };
    append(roots, 0);
    return result;
  }, [expanded, layers, roots, showAll]);

  useEffect(() => {
    if (query) return;
    rows.forEach(({ node }) => { if (node && expanded.has(node.key)) load(node); });
  }, [expanded, load, query, rows]);

  useEffect(() => {
    if (!context || query || initialized.current || interacted.current) return;
    const key = currentTreePath(context).at(-1)!;
    const layer = layers[key];
    if (!layer || layer.loading || layer.error) return;
    const index = layer.items.findIndex((node) => node.mention?.enabled);
    if (index >= 8) setShowAll((current) => new Set([...current, key]));
    setActive(index >= 0 ? layer.items[index].key : key);
    initialized.current = true;
  }, [context, layers, query]);

  const searchRows: ComposerTreeRow[] = search.items.map((mention) => ({
    key: mention.id, label: mention.label, depth: 0, node: { key: mention.id, label: mention.label, kind: 'chat', agentId: '', mention },
  }));
  if (search.error) searchRows.push({ key: 'search-error', label: '搜索失败，重试', detail: search.error, depth: 0, status: 'error', parentKey: 'search' });
  else if (search.after && !search.loading) searchRows.push({ key: 'search-more', label: '加载更多', depth: 0, status: 'more', parentKey: 'search' });
  const visibleRows = query ? searchRows : rows;
  const focus = (key: string) => { interacted.current = true; focusVersion.current += 1; setActive(key); };
  const activate = (row: ComposerTreeRow): ChatTreeMention | undefined => {
    focus(row.key);
    if (row.parentKey === 'search') {
      if (row.status === 'more') setSearchCursor(search.after ?? undefined);
      else setSearchRevision((current) => current + 1);
    }
    else if (row.status === 'more') {
      const parentKey = row.parentKey!;
      setShowAll((current) => new Set([...current, parentKey]));
      // The disclosure row disappears. Continue from the first usable new Chat,
      // or keep a stable parent selected when the remaining chats are disabled.
      setActive(layers[parentKey]?.items.slice(8).find((node) => node.mention?.enabled)?.key ?? parentKey);
    }
    else if (row.status === 'error') {
      const parent = rows.find((item) => item.key === row.parentKey)?.node;
      if (parent) { setActive(parent.key); load(parent, true); }
    } else if (row.node?.kind === 'chat') return row.node.mention?.enabled ? row.node.mention : undefined;
    else if (row.node) {
      const next = new Set(expanded);
      if (next.has(row.key)) {
        next.delete(row.key);
        // Cancel descendants too; a late result must not reopen a closed branch.
        const index = rows.findIndex((item) => item.key === row.key);
        const cancelled = [row.key];
        for (const child of rows.slice(index + 1)) {
          if (child.depth <= row.depth) break;
          if (child.node) { next.delete(child.key); cancelled.push(child.key); }
        }
        const nextLayers = { ...layerRef.current };
        for (const key of cancelled) {
          const controller = requests.current.get(key);
          if (controller) { controller.abort(); requests.current.delete(key); delete nextLayers[key]; }
        }
        layerRef.current = nextLayers;
        setLayers(nextLayers);
      } else next.add(row.key);
      setExpanded(next);
    }
  };
  return { rows: visibleRows, active, focus, activate, expanded, rootError, loading: !context && !rootError,
    search, retry: () => setRevision((current) => current + 1) };
}
