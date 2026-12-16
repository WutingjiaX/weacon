import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

interface Hook {
  sourcePath: string;
  enabled: boolean;
  trustStatus: string;
  command?: string;
  handler?: { command?: string };
  key?: string;
}
export interface NativeHookReport { data: Array<{ hooks: Hook[]; error?: string }> }

/** Read the native resolved hook policy; never call config/write or grant trust. */
export function nativeHookEnv(provider: 'codex' | 'traex', providerHome?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, WEACON_INTERNAL_PROCESS: '1' };
  if (provider === 'traex') {
    const bin = path.join(os.homedir(), '.local', 'bin');
    const entries = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
    env.PATH = entries.includes(bin) ? entries.join(path.delimiter) : [bin, ...entries].join(path.delimiter);
  }
  return { ...env, ...(providerHome ? { [provider === 'traex' ? 'TRAE_HOME' : 'CODEX_HOME']: providerHome } : {}) };
}

export async function readNativeHooks(provider: 'codex' | 'traex', providerHome: string, cwd: string): Promise<NativeHookReport> {
  const label = provider === 'traex' ? 'TraeX' : 'Codex';
  const child = spawn(provider, ['app-server', '--stdio'], {
    env: nativeHookEnv(provider, providerHome),
    cwd, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let nextId = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const rejectAll = (error: Error) => { for (const entry of pending.values()) entry.reject(error); pending.clear(); };
  const timer = setTimeout(() => { rejectAll(new Error(`${label} hook inspection timed out`)); child.kill('SIGKILL'); }, 10_000);
  child.on('error', rejectAll);
  child.on('close', () => rejectAll(new Error(`${label} app-server closed before hook inspection completed`)));
  child.stdin.on('error', rejectAll);
  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 2_000_000) { rejectAll(new Error(`${label} hook response too large`)); child.kill('SIGKILL'); return; }
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
        const request = message.id === undefined ? undefined : pending.get(message.id);
        if (!request) continue;
        pending.delete(message.id!);
        if (message.error) request.reject(new Error(`${label} hooks/list unsupported or rejected`));
        else request.resolve(message.result);
      } catch { /* Ignore native non-protocol output. */ }
    }
  });
  const rpc = (method: string, params: unknown) => new Promise<unknown>((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  try {
    await rpc('initialize', { clientInfo: { name: 'weacon-plugin-doctor', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    const result = await rpc('hooks/list', { cwds: [cwd] }) as NativeHookReport;
    if (!Array.isArray(result.data)) throw new Error(`Unsupported ${label} hooks/list response`);
    return result;
  } finally {
    clearTimeout(timer);
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 1_000);
    killTimer.unref();
    child.once('close', () => clearTimeout(killTimer));
  }
}
