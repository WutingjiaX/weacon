export class GitCommandQueueBusyError extends Error {
  constructor() {
    super('task-git: command queue busy; retry later');
  }
}

export class GitCommandScheduler {
  private running = 0;
  private waiting: Array<() => void> = [];
  private statuses = new Map<string, Promise<{ output: string; truncated: boolean }>>();

  constructor(private readonly concurrency = 2, private readonly maxQueued = 64) {}

  run<T>(execute: () => Promise<T>): Promise<T> {
    if (this.running >= this.concurrency && this.waiting.length >= this.maxQueued) {
      return Promise.reject(new GitCommandQueueBusyError());
    }
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.running += 1;
        Promise.resolve().then(execute).then(resolve, reject).finally(() => {
          this.running -= 1;
          this.waiting.shift()?.();
        });
      };
      if (this.running < this.concurrency) start();
      else this.waiting.push(start);
    });
  }

  status(directory: string, execute: () => Promise<{ output: string; truncated: boolean }>) {
    const existing = this.statuses.get(directory);
    if (existing) return existing;
    const promise = this.run(execute).finally(() => { this.statuses.delete(directory); });
    this.statuses.set(directory, promise);
    return promise;
  }
}
