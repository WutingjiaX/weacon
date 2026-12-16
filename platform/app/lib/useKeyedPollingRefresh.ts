'use client';

import { useCallback, useEffect, useRef } from 'react';
import { SerializedRefresh } from './serializedRefresh';

/** Each resource keeps its own timer when siblings are added, removed, or reordered. */
export function useKeyedPollingRefresh<T>(
  keys: readonly string[],
  load: (key: string, signal: AbortSignal) => Promise<T>,
  intervalMs = 5_000,
) {
  const latestLoad = useRef(load);
  latestLoad.current = load;
  const mounted = useRef(true);
  const entries = useRef(new Map<string, {
    request: SerializedRefresh<T>;
    timer?: number;
    interval?: number;
  }>());
  const getEntry = useCallback((key: string) => {
    let entry = entries.current.get(key);
    if (!entry) {
      entry = { request: new SerializedRefresh((signal) => latestLoad.current(key, signal)) };
      entries.current.set(key, entry);
    }
    return entry;
  }, []);
  const keysKey = JSON.stringify([...new Set(keys)].sort());

  useEffect(() => {
    const desired = new Set<string>(JSON.parse(keysKey));
    for (const [key, entry] of entries.current) {
      if (desired.has(key)) continue;
      if (entry.timer !== undefined) window.clearInterval(entry.timer);
      entry.request.dispose();
      entries.current.delete(key);
    }
    for (const key of desired) {
      const entry = getEntry(key);
      if (entry.timer !== undefined && entry.interval === intervalMs) continue;
      if (entry.timer !== undefined) window.clearInterval(entry.timer);
      const poll = () => { void entry.request.refresh().catch(() => undefined); };
      poll();
      entry.timer = window.setInterval(poll, intervalMs);
      entry.interval = intervalMs;
    }
  }, [getEntry, intervalMs, keysKey]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const entry of entries.current.values()) {
        if (entry.timer !== undefined) window.clearInterval(entry.timer);
        entry.request.dispose();
      }
      entries.current.clear();
    };
  }, []);

  // Explicit refreshes must observe writes committed after an in-flight poll began.
  return useCallback((key: string, fresh = true) => mounted.current
    ? getEntry(key).request.refresh(fresh) : Promise.resolve(undefined), [getEntry]);
}
