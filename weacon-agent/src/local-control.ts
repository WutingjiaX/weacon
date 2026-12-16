import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { weaconHome, ensureWeaconHome } from './identity.js';

interface LocalControlState { url: string; token: string; pid: number; transport?: 'reverse-ws'; weaconUrl?: string; bindingFingerprint?: string }
type LocalControlDiscovery = { state: LocalControlState; pidCheckDenied?: boolean }
  | { error: 'LOCAL_AGENT_NOT_RUNNING' | 'LOCAL_CONTROL_ACCESS_DENIED' | 'LOCAL_CONTROL_INVALID' };

function statePath(): string {
  return path.join(weaconHome(), 'agent-local-control.json');
}

export function publishLocalControl(port: number, ws?: { transport: 'reverse-ws'; weaconUrl: string }, bindingFingerprint?: string): LocalControlState {
  const state = { url: `http://127.0.0.1:${port}`, token: crypto.randomBytes(32).toString('base64url'), pid: process.pid, ...ws,
    ...(bindingFingerprint ? { bindingFingerprint } : {}) };
  const file = statePath();
  const temporary = `${file}.${process.pid}.tmp`;
  ensureWeaconHome();
  fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, file);
  return state;
}

export function readLocalControl(): LocalControlState | null {
  const result = discoverLocalControl();
  return 'state' in result ? result.state : null;
}

export function discoverLocalControl(): LocalControlDiscovery {
  let value: Partial<LocalControlState>;
  try {
    value = JSON.parse(fs.readFileSync(statePath(), 'utf8')) as Partial<LocalControlState>;
    if (!value || typeof value.url !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(value.url)
      || typeof value.token !== 'string' || !value.token || !Number.isSafeInteger(value.pid) || value.pid! < 1) return { error: 'LOCAL_CONTROL_INVALID' };
    const port = Number(value.url.slice(value.url.lastIndexOf(':') + 1));
    if (port > 65_535) return { error: 'LOCAL_CONTROL_INVALID' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { error: 'LOCAL_AGENT_NOT_RUNNING' };
    return { error: code === 'EACCES' || code === 'EPERM' ? 'LOCAL_CONTROL_ACCESS_DENIED' : 'LOCAL_CONTROL_INVALID' };
  }
  try { process.kill(value.pid!, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A denied process inspection says nothing about liveness. The broker's ACK authenticates it.
    if (code === 'EPERM' || code === 'EACCES') return { state: value as LocalControlState, pidCheckDenied: true };
    return { error: code === 'ESRCH' ? 'LOCAL_AGENT_NOT_RUNNING' : 'LOCAL_CONTROL_INVALID' };
  }
  return { state: value as LocalControlState };
}

export function clearLocalControl(pid: number): void {
  const current = readLocalControl();
  if (current?.pid !== pid) return;
  try { fs.unlinkSync(statePath()); } catch { /* best effort */ }
}
