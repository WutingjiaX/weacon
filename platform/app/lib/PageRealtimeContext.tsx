'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { observePageRealtime, type PageRealtimeMode } from './pageRealtimeIdle';

const initialState = { mode: 'active' as PageRealtimeMode, idleVersion: 0 };
const RealtimeContext = createContext(initialState);
const RegisterContext = createContext<(() => () => void) | null>(null);

export function PageRealtimeProvider({ children }: { children: ReactNode }) {
  const [realtime, setRealtime] = useState(initialState);
  const [connections, setConnections] = useState(0);
  const hasConnections = connections > 0;
  const register = useCallback(() => {
    setConnections((count) => count + 1);
    return () => setConnections((count) => count - 1);
  }, []);

  useEffect(() => {
    if (!hasConnections) {
      setRealtime((state) => state.mode === 'active' ? state : { ...state, mode: 'active' });
      return;
    }
    const observer = observePageRealtime((mode) => {
      // React can batch a frozen tab's expiry and foreground return together.
      setRealtime((state) => ({ mode, idleVersion: state.idleVersion + Number(mode === 'paused') }));
    });
    return observer.dispose;
  }, [hasConnections]);

  return (
    <RegisterContext.Provider value={register}>
      <RealtimeContext.Provider value={realtime}>{children}</RealtimeContext.Provider>
    </RegisterContext.Provider>
  );
}

export function usePageRealtime(enabled: boolean) {
  const register = useContext(RegisterContext);
  const realtime = useContext(RealtimeContext);
  useEffect(() => {
    if (enabled) return register?.();
  }, [enabled, register]);
  return realtime;
}
