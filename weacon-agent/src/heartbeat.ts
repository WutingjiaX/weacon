import { performance } from 'node:perf_hooks';

export const ONLINE_REPORT_INTERVAL_MS = 5_000;
export const OFFLINE_REPORT_INTERVAL_MS = 60_000;
export const REPORT_DEADLINE_MS = 10_000;
const RETRY_DELAYS = [2_000, 5_000, 10_000, 20_000, 30_000, OFFLINE_REPORT_INTERVAL_MS];

export function nextReportDelay(connected: boolean, failures = 1, random = Math.random): number {
  if (connected) return ONLINE_REPORT_INTERVAL_MS;
  const base = RETRY_DELAYS[Math.min(Math.max(failures - 1, 0), RETRY_DELAYS.length - 1)];
  // Downward jitter keeps every retry within its advertised upper bound.
  return Math.round(base * (0.9 + random() * 0.1));
}

export interface HeartbeatHealth {
  enabled: boolean;
  state: 'starting' | 'waiting' | 'running' | 'fatal' | 'stopped';
  attempt: number;
  failures: number;
  lastStartedAgeMs: number | null;
  lastCompletedAgeMs: number | null;
  lastSuccessAgeMs: number | null;
  nextDueInMs: number | null;
  overdueMs: number;
  recoveries: number;
}

interface HeartbeatResult { connected: boolean; fatal?: boolean; error?: string }
type Timer = ReturnType<typeof setTimeout>;

export interface HeartbeatOptions {
  enabled?: boolean;
  report: (signal: AbortSignal, quiet: boolean) => Promise<HeartbeatResult>;
  onResult?: (result: HeartbeatResult) => void;
  warn?: (message: string) => void;
  now?: () => number;
  random?: () => number;
  setTimer?: (callback: () => void, delay: number) => Timer;
  clearTimer?: (timer: Timer) => void;
}

/** Independent timer supervises both the in-flight request and the next wakeup. */
export function createHeartbeat(options: HeartbeatOptions) {
  const now = options.now ?? (() => performance.now());
  const setTimer = options.setTimer ?? ((callback, delay) => {
    const timer = setTimeout(callback, delay);
    timer.unref();
    return timer;
  });
  const clearTimer = options.clearTimer ?? clearTimeout;
  const warn = options.warn ?? ((message) => console.warn(`[weacon-agent] ${message}`));
  const enabled = options.enabled !== false;
  let state: HeartbeatHealth['state'] = 'starting';
  let started = false;
  let attempt = 0;
  let failures = 0;
  let recoveries = 0;
  let lastStarted: number | null = null;
  let lastCompleted: number | null = null;
  let lastSuccess: number | null = null;
  let nextDue: number | null = null;
  let reportTimer: Timer | undefined;
  let watchdogTimer: Timer | undefined;
  let current: { id: number; controller: AbortController; deadline: number; timer?: Timer } | undefined;
  const isStopped = () => state === 'stopped';

  function schedule(delay: number): void {
    state = 'waiting';
    nextDue = now() + delay;
    if (reportTimer) clearTimer(reportTimer);
    reportTimer = setTimer(() => { reportTimer = undefined; void run(); }, delay);
  }

  function complete(id: number, result: HeartbeatResult): void {
    if (current?.id !== id || state !== 'running') return;
    if (current.timer) clearTimer(current.timer);
    current = undefined;
    lastCompleted = now();
    if (result.connected) { lastSuccess = lastCompleted; failures = 0; }
    else failures += 1;
    try { options.onResult?.(result); }
    catch (error) { warn(`heartbeat side effect failed: ${String(error)}`); }
    finally {
      if (!isStopped()) {
        if (result.fatal) { state = 'fatal'; nextDue = null; }
        else schedule(nextReportDelay(result.connected, failures, options.random));
      }
    }
  }

  async function run(): Promise<void> {
    if (!enabled || current || state === 'stopped' || state === 'fatal') return;
    const id = ++attempt;
    const controller = new AbortController();
    lastStarted = now();
    nextDue = null;
    state = 'running';
    current = { id, controller, deadline: lastStarted + REPORT_DEADLINE_MS };
    current.timer = setTimer(() => expire(id), REPORT_DEADLINE_MS);
    try {
      const result = await options.report(controller.signal, failures === 0 && lastSuccess !== null);
      complete(id, result);
    } catch (error) {
      if (current?.id !== id) return;
      warn(`heartbeat attempt failed: ${String(error)}`);
      complete(id, { connected: false });
    }
  }

  function expire(id: number): void {
    if (current?.id !== id) return;
    const expired = current;
    recoveries += 1;
    // Complete first: abort listeners and late promises see an obsolete cycle.
    complete(id, { connected: false, error: 'Heartbeat deadline exceeded; retrying' });
    expired.controller.abort(new Error('heartbeat deadline exceeded'));
    warn('heartbeat deadline exceeded; recovering reporter');
  }

  function watchdog(): void {
    if (isStopped()) return;
    if (current && now() >= current.deadline) {
      expire(current.id);
    } else if (state === 'waiting' && nextDue !== null && now() > nextDue + ONLINE_REPORT_INTERVAL_MS) {
      recoveries += 1;
      warn('heartbeat wakeup overdue; recovering reporter');
      if (reportTimer) clearTimer(reportTimer);
      reportTimer = undefined;
      void run();
    }
    if (!isStopped()) watchdogTimer = setTimer(watchdog, ONLINE_REPORT_INTERVAL_MS);
  }

  return {
    start(): void {
      if (started || state === 'stopped') return;
      started = true;
      if (!enabled) return;
      watchdogTimer = setTimer(watchdog, ONLINE_REPORT_INTERVAL_MS);
      void run();
    },
    stop(): void {
      state = 'stopped';
      nextDue = null;
      if (reportTimer) clearTimer(reportTimer);
      if (watchdogTimer) clearTimer(watchdogTimer);
      const previous = current;
      current = undefined;
      if (previous?.timer) clearTimer(previous.timer);
      previous?.controller.abort(new Error('heartbeat stopped'));
    },
    snapshot(): HeartbeatHealth {
      const time = now();
      const age = (value: number | null) => value === null ? null : Math.max(0, time - value);
      const due = current?.deadline ?? nextDue;
      return {
        enabled, state, attempt, failures, recoveries,
        lastStartedAgeMs: age(lastStarted), lastCompletedAgeMs: age(lastCompleted),
        lastSuccessAgeMs: age(lastSuccess), nextDueInMs: nextDue === null ? null : nextDue - time,
        overdueMs: due === null || due === undefined ? 0 : Math.max(0, time - due),
      };
    },
  };
}

export type HeartbeatHandle = ReturnType<typeof createHeartbeat>;
