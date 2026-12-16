/** Coalesce polls, but queue a fresh read after mutations that race an older read. */
export class SerializedRefresh<T> {
  private controller = new AbortController();
  private disposed = false;
  private running: Promise<T | undefined> | null = null;
  private queued: Promise<T | undefined> | null = null;

  constructor(private readonly load: (signal: AbortSignal) => Promise<T>) {}

  refresh(fresh = false): Promise<T | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    if (this.running) {
      if (!fresh) return this.running;
      if (!this.queued) {
        // The old snapshot predates a write; consumers must not publish it.
        this.controller.abort();
        const next = () => {
          this.queued = null;
          return this.refresh();
        };
        this.queued = this.running.then(next, next);
      }
      return this.queued;
    }
    const controller = new AbortController();
    this.controller = controller;
    const request = Promise.resolve().then(() => {
      if (!controller.signal.aborted) return this.load(controller.signal);
    }).finally(() => {
      if (this.running === request) this.running = null;
    });
    this.running = request;
    return request;
  }

  dispose() {
    this.disposed = true;
    this.controller.abort();
  }
}
