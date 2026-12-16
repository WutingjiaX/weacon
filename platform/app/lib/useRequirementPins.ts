'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RequirementSummary } from '@/module/teams/types';

function readPins(key: string): number[] {
  try {
    const ids = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    return Array.isArray(ids) ? [...new Set<number>(ids.filter((id) => Number.isSafeInteger(id) && id > 0))] : [];
  } catch {
    return [];
  }
}

/** Personal ordering only. Team summaries and the order seen by other members are unchanged. */
export function useRequirementPins(userId: string | undefined, teamId: number | null, items: RequirementSummary[]) {
  const key = userId && teamId ? `weacon:requirements:pins:${userId}:${teamId}` : null;
  const [pins, setPins] = useState<{ key: string; ids: number[] } | null>(null);
  useEffect(() => {
    if (!key) return;
    const sync = () => setPins({ key, ids: readPins(key) });
    sync();
    const onStorage = (event: StorageEvent) => {
      if (event.key === key || event.key === null) sync();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);

  const pinned = useMemo(() => new Set(pins?.key === key ? pins.ids : []), [pins, key]);
  const requirements = useMemo(() => {
    if (!pinned.size) return items;
    const byId = new Map(items.map((item) => [item.id, item]));
    const first = Array.from(pinned, (id) => byId.get(id)).filter((item): item is RequirementSummary => !!item);
    return [...first, ...items.filter((item) => !pinned.has(item.id))];
  }, [items, pinned]);

  const setPinned = useCallback((id: number, value: boolean) => {
    if (!key || pinned.has(id) === value) return;
    const ids = value ? [id, ...pinned] : [...pinned].filter((item) => item !== id);
    setPins({ key, ids });
    try { window.localStorage.setItem(key, JSON.stringify(ids)); } catch { /* Keep in-memory ordering. */ }
  }, [key, pinned]);

  return { requirements, pinned, setPinned };
}
