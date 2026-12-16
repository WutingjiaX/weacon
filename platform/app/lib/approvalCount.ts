'use client';

import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { withBase } from './basePath';

export const ApprovalCountContext = createContext<{ count: number; refresh: () => void }>({ count: 0, refresh: () => {} });

export function usePersonalApprovalCount(userId?: string) {
  const [count, setCount] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);
  const refresh = useCallback(async () => {
    if (!userId || document.hidden) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const res = await fetch(withBase('/api/user/approvals/count'), { cache: 'no-store', signal: controller.signal });
      if (!res.ok) return;
      const data = await res.json();
      if (!controller.signal.aborted && Number.isSafeInteger(data.count)) setCount(data.count);
    } catch { /* Retain the last successful count until the next poll. */ }
  }, [userId]);
  useEffect(() => {
    setCount(0);
    if (!userId) return;
    void refresh();
    const timer = setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      request.current?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [refresh, userId]);
  return useMemo(() => ({ count, refresh }), [count, refresh]);
}
