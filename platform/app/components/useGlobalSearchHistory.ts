'use client';

import { useCallback, useEffect, useState } from 'react';
import { searchQueryError } from '../lib/globalFileSearch';

export const SEARCH_HISTORY_LIMIT = 20;
const storageKey = (userId: string) => `weacon:search-history:${encodeURIComponent(userId)}`;

function readHistory(userId: string): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey(userId)) ?? '[]');
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim()).filter((item) => item && !searchQueryError(item)))].slice(0, SEARCH_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

/** Only query text is persisted, scoped to the signed-in browser account. */
export function useGlobalSearchHistory(userId: string | undefined) {
  const [state, setState] = useState<{ userId?: string; queries: string[] }>({ queries: [] });
  useEffect(() => {
    setState({ userId, queries: userId ? readHistory(userId) : [] });
  }, [userId]);
  useEffect(() => {
    if (!userId || state.userId !== userId) return;
    try {
      if (state.queries.length) window.localStorage.setItem(storageKey(userId), JSON.stringify(state.queries));
      else window.localStorage.removeItem(storageKey(userId));
    } catch {
      // Restricted browsers still keep history for this mounted shell.
    }
  }, [state, userId]);

  const recordHistory = useCallback((value: string) => {
    const query = value.trim();
    if (!userId || !query || searchQueryError(query)) return;
    setState((current) => {
      if (current.userId !== userId || current.queries[0] === query) return current;
      return { userId, queries: [query, ...current.queries.filter((item) => item !== query)].slice(0, SEARCH_HISTORY_LIMIT) };
    });
  }, [userId]);
  const removeHistory = useCallback((query: string) => {
    setState((current) => current.userId === userId
      ? { userId, queries: current.queries.filter((item) => item !== query) } : current);
  }, [userId]);
  const clearHistory = useCallback(() => setState({ userId, queries: [] }), [userId]);
  return { history: state.userId === userId ? state.queries : [], recordHistory, removeHistory, clearHistory };
}
