import 'server-only';
import { claimSubagentNotification, finishSubagentNotification } from './subagent-notification-outbox';
import { notifySubagentResumed } from './subagent-notifier';

const KEY = Symbol.for('weacon.subagent-notification.runtime');
interface RuntimeState { timer?: ReturnType<typeof setInterval>; running: boolean }
type RuntimeGlobal = typeof globalThis & { [KEY]?: RuntimeState };

// Lark's underlying request can outlive this attempt. A stable message UUID
// makes a late response and a later retry refer to the same notification.
async function deliverWithTimeout(chatId: string, actionId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      notifySubagentResumed(chatId, actionId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Subagent notification delivery timed out')), 30_000);
        timer.unref?.();
      }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Each job settles independently; one failed delivery cannot block other rounds. */
export async function drainSubagentNotifications(): Promise<void> {
  for (let count = 0; count < 10; count++) {
    const job = await claimSubagentNotification();
    if (!job) return;
    try {
      await deliverWithTimeout(job.chat_id, job.action_id);
      await finishSubagentNotification(job, true);
    } catch (error) {
      await finishSubagentNotification(job, false);
      console.warn('[weacon-subagent-notification] delivery deferred:', error instanceof Error ? error.message : String(error));
    }
  }
}

export function startSubagentNotificationRuntime(): void {
  const global = globalThis as RuntimeGlobal;
  if (global[KEY]) return;
  const state: RuntimeState = { running: false };
  global[KEY] = state;
  const tick = async () => {
    if (state.running) return;
    state.running = true;
    try { await drainSubagentNotifications(); }
    catch (error) { console.warn('[weacon-subagent-notification] recovery deferred:', error instanceof Error ? error.message : String(error)); }
    finally { state.running = false; }
  };
  void tick();
  state.timer = setInterval(() => void tick(), 5_000);
  state.timer.unref?.();
}
