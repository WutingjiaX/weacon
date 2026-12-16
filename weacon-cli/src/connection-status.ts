import fs from 'node:fs';
import path from 'node:path';
import { ensureWeaconHome } from './singleton.js';

export interface ConnectionStatus {
  state: 'connecting' | 'retrying' | 'visible' | 'fatal';
  message?: string;
  transport?: 'direct-http' | 'reverse-sse' | 'reverse-ws';
  agentPid: number;
  updatedAt: string;
}

export function connectionStatusPath(): string {
  return path.join(ensureWeaconHome(), 'weacon-agent-connection.json');
}

export function clearConnectionStatus(): void {
  try { fs.unlinkSync(connectionStatusPath()); } catch { /* absent is expected */ }
}

export function readConnectionStatus(): ConnectionStatus | null {
  try {
    const value = JSON.parse(fs.readFileSync(connectionStatusPath(), 'utf8')) as Partial<ConnectionStatus>;
    if (
      !['connecting', 'retrying', 'visible', 'fatal'].includes(value.state ?? '') ||
      !Number.isInteger(value.agentPid) ||
      typeof value.updatedAt !== 'string'
    ) return null;
    return value as ConnectionStatus;
  } catch {
    return null;
  }
}
