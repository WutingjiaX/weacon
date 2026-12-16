import { Worker } from 'node:worker_threads';
import type { NativeSessionHistory } from './session-history.js';
import type { NativeHistoryRequest } from './session-history-reader.js';

export type HistoryWorkerReply = { result: NativeSessionHistory } | { error: string };
interface Job { start: () => void }

/** One parsing worker per Agent, bounded waiting queue, and an end-to-end deadline. */
export class HistoryWorkerQueue {
  private waiting: Job[] = [];
  private running?: Job;
  private pending = new Map<string, Promise<NativeSessionHistory>>();

  constructor(
    private readonly workerUrl = new URL('./session-history-worker.js', import.meta.url),
    private readonly timeoutMs = 45_000,
    private readonly maxQueued = 8,
  ) {}

  run(key: string, input: NativeHistoryRequest): Promise<NativeSessionHistory> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    if (this.pending.size >= this.maxQueued + 1) {
      return Promise.reject(new Error('session history reader busy; retry later'));
    }
    const promise = new Promise<NativeSessionHistory>((resolve, reject) => {
      let worker: Worker | undefined;
      let finished = false;
      const finish = async (reply: HistoryWorkerReply) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.waiting = this.waiting.filter((candidate) => candidate !== job);
        // Do not reuse the slot until the old thread (and its open fds) is gone.
        try { if (worker) await worker.terminate(); }
        catch (error) { reply = { error: `history worker cleanup failed: ${String(error)}` }; }
        if (this.running === job) this.running = undefined;
        this.pending.delete(key);
        if ('error' in reply) reject(new Error(reply.error));
        else resolve(reply.result);
        this.pump();
      };
      const job: Job = {
        start: () => {
          try {
            worker = new Worker(this.workerUrl, { workerData: input, execArgv: [], trackUnmanagedFds: true });
            worker.once('message', (reply: HistoryWorkerReply) => { void finish(reply); });
            worker.once('error', (error) => { void finish({ error: error.message }); });
            worker.once('exit', (code) => { void finish({ error: `history worker exited without a result (${code})` }); });
          } catch (error) {
            void finish({ error: error instanceof Error ? error.message : String(error) });
          }
        },
      };
      const timer = setTimeout(() => { void finish({ error: 'session history read timed out' }); }, this.timeoutMs);
      this.waiting.push(job);
      // Defer startup until the coalescing map contains this promise.
      queueMicrotask(() => this.pump());
    });
    this.pending.set(key, promise);
    return promise;
  }

  private pump(): void {
    if (this.running) return;
    const next = this.waiting.shift();
    if (!next) return;
    this.running = next;
    next.start();
  }
}
