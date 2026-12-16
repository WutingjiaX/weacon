import fs from 'node:fs/promises';
import path from 'node:path';

/** Diagnostic writes never apply backpressure to an action. Includes the active batch. */
export class ActionLogWriter {
  private queue: Array<{ file: string; text: string; bytes: number }> = [];
  private pendingBytes = 0;
  private running = false;
  private scheduled = false;
  private waiters = new Set<() => void>();
  readonly stats = { dropped: 0, failed: 0 };

  constructor(
    private readonly append = async (file: string, text: string) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, text, { encoding: 'utf8', mode: 0o600 });
    },
    private readonly maxBytes = 2 * 1024 * 1024,
  ) {}

  enqueue(file: string, text: string): void {
    const bytes = Buffer.byteLength(text);
    if (this.pendingBytes + bytes > this.maxBytes) { this.stats.dropped += 1; return; }
    this.queue.push({ file, text, bytes });
    this.pendingBytes += bytes;
    if (this.running || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; void this.drain(); });
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.queue.length) {
        const first = this.queue.shift()!;
        const batch = [first];
        let bytes = first.bytes;
        while (this.queue[0]?.file === first.file && bytes + this.queue[0].bytes <= 64 * 1024) {
          const next = this.queue.shift()!;
          batch.push(next);
          bytes += next.bytes;
        }
        try { await this.append(first.file, batch.map((entry) => entry.text).join('')); }
        catch { this.stats.failed += batch.length; }
        finally { this.pendingBytes -= bytes; }
        // Yield even when a mocked/cached writer completes immediately.
        if (this.queue.length) await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      this.running = false;
      for (const resolve of this.waiters) resolve();
      this.waiters.clear();
    }
  }

  /** Only shutdown/history readers wait; a stalled disk cannot hold shutdown forever. */
  flush(timeoutMs = 2_000): Promise<boolean> {
    if (!this.running && !this.scheduled && !this.queue.length) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(true); };
      const timer = setTimeout(() => { this.waiters.delete(done); resolve(false); }, timeoutMs);
      this.waiters.add(done);
    });
  }
}
