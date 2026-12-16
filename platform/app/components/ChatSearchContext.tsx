'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';

export interface SearchNavigation { requestId: number; id: string; rowKey: string }
export const ChatSearchContext = createContext<SearchNavigation | null>(null);
export const ChatSearchExpansionContext = createContext<{
  suppressedGroups: ReadonlySet<string>;
  suppressGroup: (key: string) => void;
  manualDisclosures: ReadonlyMap<string, boolean>;
  setDisclosure: (key: string, expanded: boolean) => void;
}>({ suppressedGroups: new Set(), suppressGroup: () => {}, manualDisclosures: new Map(), setDisclosure: () => {} });
const SearchMessageContext = createContext<{ id: string; requestId: number } | null>(null);

export function ChatSearchTarget({ id, children }: { id: string; children: ReactNode }) {
  const navigation = useContext(ChatSearchContext);
  const selected = navigation?.id === id;
  return <SearchMessageContext.Provider value={selected ? { id, requestId: navigation.requestId } : null}>
    <div data-chat-search-key={id} data-chat-search-current={selected || undefined}>{children}</div>
  </SearchMessageContext.Provider>;
}

/** Search expansion is temporary; a manual toggle takes ownership until the next request. */
export function useChatSearchDisclosure(kind = 'bubble'): [boolean, (value: boolean | ((current: boolean) => boolean)) => void] {
  const selection = useContext(SearchMessageContext);
  const token = selection?.requestId ?? null;
  const { manualDisclosures, setDisclosure } = useContext(ChatSearchExpansionContext);
  const key = selection ? `${selection.id}:${kind}` : '';
  const override = selection ? manualDisclosures.get(key) : undefined;
  const [manual, setManual] = useState({ value: false, token: null as number | null });
  const expanded = override ?? (manual.token === token ? manual.value : token != null || manual.value);
  const setExpanded = (value: boolean | ((current: boolean) => boolean)) => {
    const next = typeof value === 'function' ? value(expanded) : value;
    setManual({ token, value: next });
    if (selection) setDisclosure(key, next);
  };
  return [expanded, setExpanded];
}
