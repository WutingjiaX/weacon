import fs from 'node:fs';
import path from 'node:path';
import { weaconHome } from './identity.js';

export type ConnectionState = 'connecting' | 'retrying' | 'visible' | 'fatal';

function statusPath(): string {
  return path.join(weaconHome(), 'weacon-agent-connection.json');
}

/** Publish machine-readable startup state for the supervising weacon-cli. */
export function writeConnectionStatus(state: ConnectionState, message?: string, transport?: 'direct-http' | 'reverse-sse' | 'reverse-ws'): void {
  if (process.env.WEACON_CLI_SUPERVISED !== '1') return;
  const auth = process.env.WEACON_AUTH;
  const safeMessage = auth ? message?.replaceAll(auth, '[REDACTED]') : message;
  const file = statusPath();
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(weaconHome(), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify({
      state,
      message: safeMessage,
      transport,
      agentPid: process.pid,
      updatedAt: new Date().toISOString(),
    }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
  }
}
