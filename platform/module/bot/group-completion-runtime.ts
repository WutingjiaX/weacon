import 'server-only';
import { deliverGroupCompletion } from './group-completion-delivery';
import {
  claimGroupCompletionJobs,
  finishGroupCompletion,
  GROUP_COMPLETION_ATTEMPT_TIMEOUT_SECONDS,
  type GroupCompletionDeliveryResult,
  type GroupCompletionJob,
} from './group-completion-outbox';

const KEY = Symbol.for('weacon.group-bot-completion.runtime');
type RuntimeState = { running: boolean; timer?: ReturnType<typeof setInterval> };
type RuntimeGlobal = typeof globalThis & { [KEY]?: RuntimeState };

async function deliver(job: GroupCompletionJob): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: GroupCompletionDeliveryResult | 'retry';
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(controller.signal.reason);
      }, GROUP_COMPLETION_ATTEMPT_TIMEOUT_SECONDS * 1_000);
      timer.unref?.();
    });
    result = await Promise.race([deliverGroupCompletion(job, controller.signal), timeout]);
  } catch {
    result = 'retry';
  } finally {
    clearTimeout(timer);
  }
  await finishGroupCompletion(job, result);
}

export async function drainGroupCompletionNotifications(): Promise<void> {
  const jobs = await claimGroupCompletionJobs();
  const results = await Promise.allSettled(jobs.map(deliver));
  if (results.some((result) => result.status === 'rejected')) {
    console.warn('[weacon-group-bot-completion] delivery receipts deferred');
  }
}

export function startGroupCompletionRuntime(): void {
  const global = globalThis as RuntimeGlobal;
  if (global[KEY]) return;
  const state: RuntimeState = { running: false };
  global[KEY] = state;
  const tick = async () => {
    if (state.running) return;
    state.running = true;
    try { await drainGroupCompletionNotifications(); }
    catch { console.warn('[weacon-group-bot-completion] queue processing deferred'); }
    finally { state.running = false; }
  };
  void tick();
  state.timer = setInterval(() => void tick(), 5_000);
  state.timer.unref?.();
}
