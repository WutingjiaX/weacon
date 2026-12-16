/**
 * Best-effort diagnostics have bounded backlog and one active DB write per
 * queue. Enqueue never invokes a job in the caller's request stack. Do not use
 * this for delivery outboxes, business state, or anything requiring durability.
 */
export function createBackgroundLogQueue(capacity = 200) {
  const jobs: Array<() => Promise<void>> = [];
  let active = false;
  let scheduled = false;
  const waiters = new Set<() => void>();
  const stats = { dropped: 0, failed: 0 };
  const drain = async () => {
    scheduled = false;
    active = true;
    try {
      while (jobs.length) {
        const job = jobs.shift()!;
        try { await job(); } catch { stats.failed += 1; }
        if (jobs.length) await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      active = false;
      for (const resolve of waiters) resolve();
      waiters.clear();
    }
  };
  return {
    stats,
    enqueue(job: () => Promise<void>): boolean {
      if (jobs.length + Number(active) >= capacity) { stats.dropped += 1; return false; }
      jobs.push(job);
      if (!active && !scheduled) { scheduled = true; setImmediate(() => void drain()); }
      return true;
    },
    flush(timeoutMs = 2_000): Promise<boolean> {
      if (!active && !scheduled && !jobs.length) return Promise.resolve(true);
      return new Promise((resolve) => {
        const done = () => { clearTimeout(timer); waiters.delete(done); resolve(true); };
        const timer = setTimeout(() => { waiters.delete(done); resolve(false); }, timeoutMs);
        waiters.add(done);
      });
    },
  };
}

// Survives Next development reloads; all diagnostic callers share the bound.
const KEY = Symbol.for('weacon.background-diagnostic-logs');
const state = globalThis as typeof globalThis & { [KEY]?: ReturnType<typeof createBackgroundLogQueue> };
export const backgroundLogs = state[KEY] ??= createBackgroundLogQueue();
