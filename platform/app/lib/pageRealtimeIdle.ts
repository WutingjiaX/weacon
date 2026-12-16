// A visible tab may be passively watching a turn or terminal; only time spent
// hidden counts. Connections already open are kept until the idle deadline.
export const PAGE_REALTIME_IDLE_MS = 5 * 60_000;
export type PageRealtimeMode = 'active' | 'background' | 'paused';

export function observePageRealtime(onChange: (mode: PageRealtimeMode) => void, page: Window = window) {
  let mode: PageRealtimeMode = 'active';
  let hiddenSince: number | null = null;
  let timer: number | undefined;

  const update = (next: PageRealtimeMode) => {
    if (next === mode) return;
    mode = next;
    onChange(next);
  };
  const clearTimer = () => {
    if (timer !== undefined) page.clearTimeout(timer);
    timer = undefined;
  };
  const checkDeadline = () => {
    clearTimer();
    if (hiddenSince === null || mode === 'paused') return;
    const remaining = PAGE_REALTIME_IDLE_MS - (Date.now() - hiddenSince);
    if (remaining <= 0) update('paused');
    else timer = page.setTimeout(checkDeadline, remaining);
  };
  const hide = () => {
    if (mode === 'paused' || hiddenSince !== null) return;
    hiddenSince = Date.now();
    update('background');
    checkDeadline();
  };
  const syncVisibility = () => {
    if (page.document.visibilityState !== 'visible') {
      hide();
      return;
    }
    // Hidden timers can be delayed or frozen. Check elapsed wall-clock time
    // before allowing a tab to reconnect on visibility/pageshow.
    if (hiddenSince !== null && Date.now() - hiddenSince >= PAGE_REALTIME_IDLE_MS) {
      update('paused');
    }
    hiddenSince = null;
    clearTimer();
    update('active');
  };

  page.document.addEventListener('visibilitychange', syncVisibility);
  page.addEventListener('pagehide', hide);
  page.addEventListener('pageshow', syncVisibility);
  syncVisibility();
  return {
    dispose() {
      clearTimer();
      page.document.removeEventListener('visibilitychange', syncVisibility);
      page.removeEventListener('pagehide', hide);
      page.removeEventListener('pageshow', syncVisibility);
    },
  };
}
