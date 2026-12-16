import { assertTemporaryChatActive, currentTemporaryChatScope } from '../actions/temporary-chat.js';
import { journalTemporaryProcess } from '../actions/temporary-chat-processes.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { weaconHome } from '../identity.js';
import { DSH_RUNTIME_REVISION, DSH_VERSION, record, type Row, type RuntimeManifest, type DshLaunch } from './types.js';

export function dshRuntime(): RuntimeManifest {
  const root = path.join(weaconHome(), 'runtime', 'dsh', DSH_RUNTIME_REVISION);
  const file = path.join(root, 'manifest.json');
  const value = record(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (value.version !== 1 || value.revision !== DSH_RUNTIME_REVISION || value.dshVersion !== DSH_VERSION || value.root !== root
    || value.node !== path.join(root, 'node_modules', 'node', 'bin', 'node')
    || value.lockSha256 !== crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'package-lock.json'))).digest('hex')) throw new Error('dsh runtime manifest invalid; run weacon-cli setup --dsh');
  fs.accessSync(value.node, fs.constants.X_OK);
  return value as unknown as RuntimeManifest;
}
export function dshInstalled(): boolean { try { dshRuntime(); return true; } catch { return false; } }
export function launchDsh(input: DshLaunch, env: NodeJS.ProcessEnv, onMessage?: (type: string, payload: Row) => void): {
  child: ChildProcess; done: Promise<Row>; stop(): void;
} {
  assertTemporaryChatActive();
  const runtime = dshRuntime();
  const child = spawn(runtime.node, [fileURLToPath(new URL('./worker.js', import.meta.url)), runtime.root], {
    cwd: input.cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const temporary = currentTemporaryChatScope();
  if (temporary) journalTemporaryProcess(child, temporary.taskId);
  let result: Row | undefined;
  let error: Error | undefined;
  let force: NodeJS.Timeout | undefined;
  const killGroup = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try { process.platform === 'win32' ? child.kill(signal) : process.kill(-child.pid, signal); }
    catch { /* already gone */ }
  };
  const stop = () => {
    if (child.connected) child.send({ type: 'stop' });
    if (!force) { force = setTimeout(() => killGroup('SIGKILL'), 8_000); force.unref(); }
  };
  const done = new Promise<Row>((resolve, reject) => {
    child.once('error', (value) => { error = value; });
    child.on('message', (raw: unknown) => {
      const message = record(raw);
      const payload = record(message.payload);
      if (message.type === 'result') result = payload;
      else if (message.type === 'error') error = new Error(String(payload.error ?? 'dsh runtime failed'));
      try { onMessage?.(String(message.type), payload); }
      catch (value) { error = value instanceof Error ? value : new Error('dsh event consumer failed'); stop(); }
    });
    // Do not forward arbitrary provider stderr (it can contain credentials).
    child.stderr?.resume();
    child.once('close', (code) => {
      if (force) clearTimeout(force);
      // SDK disposal targets its direct child. Reap any remaining owned tools too.
      killGroup('SIGKILL');
      if (error) reject(error);
      else if (code !== 0 || !result) reject(new Error(`dsh runtime exited without a result (${code})`));
      else resolve(result);
    });
    child.once('spawn', () => child.send({ type: 'start', payload: input }));
  });
  return { child, done, stop };
}
let querying = 0;
const waiting: Array<{ grant(): void }> = [];
async function acquireQuery(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (querying < 2) { querying++; return; }
  if (waiting.length >= 32) throw new Error('dsh 查询繁忙，请稍后重试');
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
    const entry = { grant() { cleanup(); querying++; resolve(); } };
    const cancel = () => {
      const index = waiting.indexOf(entry); if (index >= 0) waiting.splice(index, 1);
      cleanup(); reject(new Error('dsh 排队查询已取消或超时'));
    };
    const timer = setTimeout(cancel, 30_000); timer.unref();
    signal?.addEventListener('abort', cancel, { once: true });
    waiting.push(entry);
  });
}
export async function queryDsh(input: DshLaunch, env: NodeJS.ProcessEnv, timeoutMs = 30_000, signal?: AbortSignal): Promise<Row> {
  await acquireQuery(signal);
  try {
    signal?.throwIfAborted();
    const runtime = launchDsh(input, env);
    signal?.addEventListener('abort', runtime.stop, { once: true });
    const timeout = setTimeout(runtime.stop, timeoutMs); timeout.unref();
    try { const result = await runtime.done; signal?.throwIfAborted(); return result; }
    finally { clearTimeout(timeout); signal?.removeEventListener('abort', runtime.stop); }
  } finally { querying--; waiting.shift()?.grant(); }
}
