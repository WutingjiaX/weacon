'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { searchTerms, type ChatSearchMode, type ChatSearchSource } from '../lib/chatSearch';
import type { SearchListItem } from '../lib/chatSearchProjection';
import { useChatSearchEngine } from './useChatSearchEngine';
import { chatSearchDomRanges, setChatSearchHighlights } from '../lib/chatSearchDom';
import type { SearchNavigation } from './ChatSearchContext';

let activeHost: HTMLElement | null = null;
export type ChatSearchHistoryState = 'loading' | 'ready' | 'partial' | 'error';
const defaultSources = () => new Set<ChatSearchSource>(['user', 'agent']);

export function useChatSearch({ chatId, items, rootRef }: {
  chatId: string; items?: SearchListItem[]; rootRef: RefObject<HTMLDivElement | null>;
}) {
  const [owner, setOwner] = useState(chatId);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const [query, setQuery] = useState('');
  const [settledQuery, setSettledQuery] = useState('');
  const [mode, setMode] = useState<ChatSearchMode>('fuzzy');
  const [sources, setSources] = useState(defaultSources);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [navigation, setNavigation] = useState<SearchNavigation | null>(null);
  const [notice, setNotice] = useState('');
  const [suppression, setSuppression] = useState({ requestId: 0, keys: new Set<string>(), disclosures: new Map<string, boolean>() });
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const requestId = useRef(0);
  const composing = useRef(false);
  if (owner !== chatId) {
    setOwner(chatId); setOpen(false); setExpanded(true); setQuery(''); setSettledQuery('');
    setSources(defaultSources()); setMode('fuzzy'); setActiveId(null); setNavigation(null); setNotice('');
    setSuppression({ requestId: 0, keys: new Set(), disclosures: new Map() });
    composing.current = false;
  }
  useEffect(() => {
    if (composing.current) return;
    const timer = window.setTimeout(() => setSettledQuery(query), 120);
    return () => window.clearTimeout(timer);
  }, [query]);
  const engine = useChatSearchEngine({ chatId, items, open, query: settledQuery, mode, sources });
  const results = engine.results;
  const activeIndex = Math.max(0, results.findIndex((doc) => doc.id === activeId));
  const terms = useMemo(() => searchTerms(settledQuery, mode), [settledQuery, mode]);
  const busy = query !== settledQuery || engine.busy;
  useEffect(() => { setNavigation(null); setNotice(''); }, [settledQuery, mode, sources]);
  const show = useCallback(() => {
    if (!open) previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    activeHost = rootRef.current;
    setOpen(true); setExpanded(true);
    // The field is mounted by this state update; focus after React commits.
    requestAnimationFrame(() => { inputRef.current?.focus({ preventScroll: true }); inputRef.current?.select(); });
  }, [open, rootRef]);
  const close = useCallback(() => {
    setOpen(false); setNavigation(null); setNotice('');
    if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
  }, []);
  const select = useCallback((index: number) => {
    const doc = results[index];
    if (!doc || busy) return;
    setActiveId(doc.id); setExpanded(false); setNotice('');
    setNavigation({ requestId: ++requestId.current, id: doc.id, rowKey: doc.rowKey });
    inputRef.current?.focus({ preventScroll: true });
  }, [busy, results]);
  const move = useCallback((direction: number, navigate = false) => {
    const next = Math.max(0, Math.min(results.length - 1, activeIndex + direction));
    if (navigate) select(next);
    else setActiveId(results[next]?.id ?? null);
  }, [activeIndex, results, select]);

  useEffect(() => {
    const root = rootRef.current;
    if (!items || !root) return;
    const panel = root.closest('[data-chat-search-panel]') ?? root;
    const activate = () => { activeHost = root; };
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'f') return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('.xterm, .cm-editor, .monaco-editor, [data-native-search]')) return;
      if (root.getClientRects().length === 0) return;
      const hosts = [...document.querySelectorAll<HTMLElement>('[data-chat-search-host]')].filter((host) => host.getClientRects().length > 0);
      const targetPanel = target?.closest('[data-chat-search-panel]');
      const owns = targetPanel ? targetPanel === panel : activeHost?.isConnected && activeHost.getClientRects().length > 0 ? activeHost === root : hosts.length === 1;
      if (!owns) return;
      event.preventDefault(); show();
    };
    panel.addEventListener('pointerdown', activate);
    panel.addEventListener('focusin', activate);
    window.addEventListener('keydown', keydown);
    return () => {
      panel.removeEventListener('pointerdown', activate); panel.removeEventListener('focusin', activate);
      window.removeEventListener('keydown', keydown);
      if (activeHost === root) activeHost = null;
    };
  }, [items != null, rootRef, show]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !open || !terms.length) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const ids = new Set(results.map((result) => result.id));
        const ranges = [...root.querySelectorAll<HTMLElement>('[data-chat-search-key]')]
          .filter((element) => ids.has(element.dataset.chatSearchKey ?? ''))
          .flatMap((element) => chatSearchDomRanges(element, terms));
        setChatSearchHighlights(root, ranges);
      });
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['open'] });
    return () => { cancelAnimationFrame(frame); observer.disconnect(); setChatSearchHighlights(root); };
  }, [open, terms, results, rootRef]);

  const groupExpansion = {
    suppressedGroups: suppression.requestId === navigation?.requestId ? suppression.keys : new Set<string>(),
    manualDisclosures: suppression.requestId === navigation?.requestId ? suppression.disclosures : new Map<string, boolean>(),
    setDisclosure: (key: string, expanded: boolean) => {
      if (!navigation) return;
      setSuppression((previous) => ({ requestId: navigation.requestId, keys: previous.requestId === navigation.requestId ? previous.keys : new Set(), disclosures: new Map([...(previous.requestId === navigation.requestId ? previous.disclosures : []), [key, expanded]]) }));
    },
    suppressGroup: (key: string) => {
      if (!navigation) return;
      setSuppression((previous) => ({ requestId: navigation.requestId, keys: new Set([...(previous.requestId === navigation.requestId ? previous.keys : []), key]), disclosures: previous.requestId === navigation.requestId ? previous.disclosures : new Map() }));
    },
  };

  // Re-resolve the parent after the latest operation moves into a group during SSE.
  const destination = navigation && engine.targets.get(navigation.id);
  return {
    groupExpansion, enabled: items != null, open, expanded, setExpanded, query, setQuery, mode, setMode, sources, setSources,
    results, activeIndex, activeId: results[activeIndex]?.id, inputRef, composing, busy,
    show, close, select, move, notice: engine.error ?? notice, setNotice, terms,
    navigation: destination && navigation ? { ...navigation, rowKey: destination } : null,
    clearNavigation: () => setNavigation(null),
    finishComposition: (value: string) => { composing.current = false; setQuery(value); setSettledQuery(value); },
  };
}
export type ChatSearchController = ReturnType<typeof useChatSearch>;
