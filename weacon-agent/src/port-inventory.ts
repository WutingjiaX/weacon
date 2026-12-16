import { scanListeningPorts, type ListeningPortScan } from './actions/ports.js';

export const PORT_INVENTORY_INTERVAL_MS = 5_000;

export interface PortInventorySnapshot extends ListeningPortScan {
  scannedAt: string;
}

export type PortInventoryListener = (snapshot: PortInventorySnapshot) => void;

export class PortInventory {
  private readonly listeners = new Set<PortInventoryListener>();
  private latestAttempt: PortInventorySnapshot | undefined;
  private latestComplete: PortInventorySnapshot | undefined;
  private inflight: Promise<PortInventorySnapshot> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;

  constructor(
    private readonly scan: () => Promise<ListeningPortScan> = scanListeningPorts,
    private readonly intervalMs = PORT_INVENTORY_INTERVAL_MS,
  ) {}

  async refresh(): Promise<PortInventorySnapshot> {
    if (this.inflight) return this.inflight;
    this.inflight = this.scan()
      .then((result) => {
        const snapshot = { ...result, scannedAt: new Date().toISOString() };
        this.latestAttempt = snapshot;
        if (snapshot.complete) this.latestComplete = snapshot;
        for (const listener of this.listeners) listener(snapshot);
        return snapshot;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }

  async read(): Promise<PortInventorySnapshot> {
    if (this.latestComplete) return this.latestComplete;
    const attempt = this.latestAttempt ?? await this.refresh();
    return attempt.complete ? attempt : this.latestComplete ?? attempt;
  }

  subscribe(listener: PortInventoryListener, emitCurrent = true): () => void {
    this.listeners.add(listener);
    if (emitCurrent && this.latestAttempt) {
      const current = this.latestAttempt;
      queueMicrotask(() => {
        if (this.listeners.has(listener)) listener(current);
      });
    }
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const schedule = () => {
      if (!this.started) return;
      this.timer = setTimeout(() => {
        void this.refresh()
          .catch((err) => {
            console.warn('[weacon-agent] port inventory scan failed:', err instanceof Error ? err.message : err);
          })
          .finally(schedule);
      }, this.intervalMs);
      this.timer.unref();
    };
    void this.refresh()
      .catch((err) => {
        console.warn('[weacon-agent] initial port inventory scan failed:', err instanceof Error ? err.message : err);
      })
      .finally(schedule);
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    await this.inflight?.catch(() => undefined);
  }
}

const sharedPortInventory = new PortInventory();

export function startPortInventory(): { stop: () => Promise<void> } {
  sharedPortInventory.start();
  return { stop: () => sharedPortInventory.stop() };
}

export async function readPortInventory(): Promise<PortInventorySnapshot> {
  return sharedPortInventory.read();
}

export function subscribePortInventory(listener: PortInventoryListener): () => void {
  return sharedPortInventory.subscribe(listener);
}
