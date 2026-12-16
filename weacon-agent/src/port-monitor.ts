import fs from 'node:fs';
import path from 'node:path';
import type { ListeningPort } from './actions/ports.js';
import { sendCallback } from './callback.js';
import { weaconHome } from './identity.js';
import {
  subscribePortInventory,
  type PortInventoryListener,
  type PortInventorySnapshot,
} from './port-inventory.js';

const SCHEMA_VERSION = 1;

export interface PortMonitorSnapshot {
  schemaVersion: 1;
  initialized: true;
  updatedAt: string;
  ports: StoredPort[];
}

export interface StoredPort {
  address: string;
  port: number;
}

export interface PortMonitorHandle {
  stop: () => Promise<void>;
}

export function portMonitorStatePath(): string {
  return path.join(weaconHome(), 'state', 'port-monitor.json');
}

export function portIdentity(port: Pick<ListeningPort, 'address' | 'port'>): string {
  return `${port.address.trim().toLowerCase()}:${port.port}`;
}

export function isIntranetReachablePort(port: ListeningPort): boolean {
  const address = port.address.trim().toLowerCase();
  const loopback = address === 'localhost' || address === '127.0.0.1' || address === '::1';
  return !loopback && port.pid !== process.pid;
}

export function notificationPorts(ports: ListeningPort[]): Array<Pick<ListeningPort, 'address' | 'port' | 'pid' | 'process'>> {
  return ports.map(({ address, port, pid, process }) => ({ address, port, pid, process }));
}

function isSnapshot(value: unknown): value is PortMonitorSnapshot {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === SCHEMA_VERSION
    && record.initialized === true
    && Array.isArray(record.ports)
    && record.ports.every((port) => {
      if (!port || typeof port !== 'object') return false;
      const item = port as Record<string, unknown>;
      return typeof item.address === 'string'
        && Number.isInteger(item.port);
    });
}

export function readPortMonitorSnapshot(file = portMonitorStatePath()): PortMonitorSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isSnapshot(parsed)) throw new Error('unsupported snapshot schema');
    return parsed;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    const backup = `${file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(file, backup);
      console.warn(`[weacon-agent] invalid port snapshot moved to ${backup}`);
    } catch {
      console.warn('[weacon-agent] invalid port snapshot could not be backed up');
    }
    return null;
  }
}

export function writePortMonitorSnapshot(
  ports: StoredPort[],
  file = portMonitorStatePath(),
  now = new Date(),
): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const snapshot: PortMonitorSnapshot = {
    schemaVersion: SCHEMA_VERSION,
    initialized: true,
    updatedAt: now.toISOString(),
    ports,
  };
  fs.writeFileSync(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function reconcilePortSnapshot(
  previous: StoredPort[],
  current: ListeningPort[],
  pending: Set<string>,
): { persisted: StoredPort[]; discovered: ListeningPort[]; nextPending: Set<string> } {
  const previousKeys = new Set(previous.map(portIdentity));
  const currentByKey = new Map(current.map((port) => [portIdentity(port), port]));
  const newKeys = new Set([...currentByKey.keys()].filter((key) => !previousKeys.has(key)));
  const confirmedKeys = new Set([...newKeys].filter((key) => pending.has(key)));
  const persisted = current
    .filter((port) => previousKeys.has(portIdentity(port)) || confirmedKeys.has(portIdentity(port)))
    .map(({ address, port }) => ({ address, port }));
  const discovered = current.filter((port) => confirmedKeys.has(portIdentity(port)));
  return { persisted, discovered, nextPending: newKeys };
}

export function startPortMonitor(
  weaconUrl: string,
  options: {
    stateFile?: string;
    subscribe?: (listener: PortInventoryListener) => () => void;
    notify?: (ports: ListeningPort[]) => Promise<boolean>;
  } = {},
): PortMonitorHandle {
  const stateFile = options.stateFile ?? portMonitorStatePath();
  const subscribe = options.subscribe ?? subscribePortInventory;
  const notify = options.notify ?? ((ports) =>
    sendCallback(weaconUrl, {
      actionType: 'port-discovered',
      stage: 'detected',
      notify: true,
      payload: { ports: notificationPorts(ports) },
    }));
  let snapshot = readPortMonitorSnapshot(stateFile);
  let pending = new Set<string>();
  let processing = Promise.resolve();

  const consume = async (result: PortInventorySnapshot) => {
    try {
      if (!result.complete) {
        console.warn(`[weacon-agent] port monitor skipped degraded scan: ${result.degradedReason ?? 'unknown reason'}`);
        return;
      }
      const current = result.ports.filter(isIntranetReachablePort);
      if (!snapshot) {
        writePortMonitorSnapshot(current.map(({ address, port }) => ({ address, port })), stateFile);
        snapshot = readPortMonitorSnapshot(stateFile);
        console.log(`[weacon-agent] port monitor baseline saved (${current.length} ports)`);
        return;
      }
      const reconciled = reconcilePortSnapshot(snapshot.ports, current, pending);
      writePortMonitorSnapshot(reconciled.persisted, stateFile);
      snapshot = readPortMonitorSnapshot(stateFile);
      pending = reconciled.nextPending;
      if (reconciled.discovered.length > 0) {
        await notify(reconciled.discovered);
        console.log(`[weacon-agent] discovered ${reconciled.discovered.length} new intranet port(s)`);
      }
    } catch (err) {
      console.warn('[weacon-agent] port monitor scan failed:', err instanceof Error ? err.message : err);
    }
  };

  const unsubscribe = subscribe((result) => {
    processing = processing.then(() => consume(result));
  });

  return {
    stop: async () => {
      unsubscribe();
      await processing;
    },
  };
}
