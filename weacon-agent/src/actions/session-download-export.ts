import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { weaconHome } from '../identity.js';
import type { ActionResult } from './index.js';
import { copySessionSnapshot } from './session-file-io.js';

const TYPE = 'chat-session-transfer';
const TTL = 24 * 60 * 60 * 1000;
const ID = /^[A-Za-z0-9_-]{8,128}$/;
const EXPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface ExportState {
  exportId: string;
  chatId: string;
  taskId: string;
  sessionId: string;
  provider: string;
  format?: string;
  status: 'preparing' | 'ready' | 'failed' | 'cancelled';
  createdAt: string;
  snapshotAt?: string;
  expiresAt: number;
  byteSize?: number;
  sha256?: string;
  error?: string;
}

const jobs = new Map<string, AbortController>();
const queues = new Map<string, Promise<void>>();
let cleanupTimer: ReturnType<typeof setInterval> | undefined;

/** Internal read handle for structured grep. The caller supplies identities, never a path. */
export async function openSessionDownloadSnapshot(payload: Record<string, unknown>) {
  const result = await sessionDownloadExport({ ...payload, operation: 'download-status' }, () => { throw new Error('snapshot missing'); });
  if (!result.ok) throw new Error(result.error || 'snapshot unavailable');
  const state = result.result as ExportState;
  if (state.status !== 'ready') throw new Error('snapshot is not ready');
  const source = path.join(directory(state.exportId), 'session.jsonl');
  if (await fs.promises.realpath(source) !== source) throw new Error('unsafe snapshot');
  const file = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await file.stat(), current = await fs.promises.lstat(source);
    if (!stat.isFile() || stat.size !== state.byteSize || stat.ino !== current.ino || stat.dev !== current.dev || current.isSymbolicLink()) throw new Error('snapshot changed');
    return { file, state };
  } catch (error) { await file.close(); throw error; }
}

function root(): string {
  return path.join(weaconHome(), 'tmp', 'session-downloads');
}

function directory(exportId: string): string {
  if (!EXPORT_ID.test(exportId)) throw new Error('invalid exportId');
  return path.join(root(), exportId);
}

function save(dir: string, state: ExportState): void {
  const temp = path.join(dir, 'state.tmp');
  fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temp, path.join(dir, 'state.json'));
}

function load(dir: string): ExportState {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as ExportState;
  } catch {
    throw new Error('export not found or expired');
  }
}

function remove(dir: string): void {
  jobs.get(dir)?.abort();
  fs.rmSync(dir, { recursive: true, force: true });
}

function clearSnapshotBytes(dir: string): void {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir) throw new Error('unsafe export directory');
  for (const entry of fs.readdirSync(dir)) {
    if (entry !== 'state.json' && entry !== 'state.tmp') fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

/** Preserve a scoped, expiring fence so cleanup may safely overtake an in-flight init. */
function cancel(dir: string, state: ExportState): void {
  jobs.get(dir)?.abort();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  clearSnapshotBytes(dir);
  save(dir, { exportId: state.exportId, chatId: state.chatId, taskId: state.taskId, sessionId: state.sessionId,
    provider: state.provider, ...(state.format ? { format: state.format } : {}), status: 'cancelled',
    createdAt: state.createdAt, expiresAt: Date.now() + TTL });
}

/** Only this feature's private export root is eligible for expiry cleanup. */
export function cleanupSessionDownloads(now = Date.now()): void {
  if (!fs.existsSync(root())) return;
  for (const entry of fs.readdirSync(root(), { withFileTypes: true })) {
    if (!entry.isDirectory() || !EXPORT_ID.test(entry.name)) continue;
    const dir = directory(entry.name);
    try {
      const state = load(dir);
      if (state.expiresAt <= now) remove(dir);
      else if (state.status === 'preparing' && !jobs.has(dir)) {
        save(dir, { ...state, status: 'failed', error: 'Agent restarted while preparing export' });
      }
    } catch {
      // An interrupted mkdir/write may leave a directory without metadata.
      if (fs.statSync(dir).mtimeMs + TTL <= now) remove(dir);
    }
  }
}

export function startSessionDownloadCleanup(): void {
  if (cleanupTimer) return;
  try { cleanupSessionDownloads(); } catch { /* cleanup must not prevent Agent startup */ }
  if (!cleanupTimer) {
    cleanupTimer = setInterval(() => {
      try { cleanupSessionDownloads(); } catch { /* retry on the next sweep */ }
    }, 60_000);
    cleanupTimer.unref();
  }
}

async function snapshot(dir: string, source: string | ((signal: AbortSignal) => Promise<string>), state: ExportState, signal: AbortSignal): Promise<void> {
  try {
    signal.throwIfAborted();
    const target = path.join(dir, 'session.jsonl');
    const resolved = typeof source === 'function' ? await source(signal) : source;
    signal.throwIfAborted();
    const { snapshotAt, byteSize, sha256 } = resolved === target
      ? await hashGeneratedSnapshot(target, signal)
      : await copySessionSnapshot(resolved, target, signal);
    signal.throwIfAborted();
    save(dir, { ...state, status: 'ready', snapshotAt, byteSize, sha256, expiresAt: Date.now() + TTL });
  } catch (error) {
    if (signal.aborted && fs.existsSync(dir)) {
      // An already-issued file open/native write may finish after cancellation.
      // This export cannot be reinitialized while its scoped fence exists.
      try { if (load(dir).status === 'cancelled') clearSnapshotBytes(dir); } catch { /* expiry may have removed it */ }
    }
    if (!signal.aborted && fs.existsSync(dir)) {
      // A killed native exporter can leave a UUID-suffixed partial file. This
      // directory belongs only to this export, so retain metadata alone.
      clearSnapshotBytes(dir);
      save(dir, { ...state, status: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    jobs.delete(dir);
  }
}

async function hashGeneratedSnapshot(file: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  let byteSize = 0;
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: 768 * 1024, signal });
    for await (const chunk of stream) { hash.update(chunk); byteSize += Buffer.byteLength(chunk); }
  } finally { await handle.close(); }
  if (!byteSize) throw new Error('empty generated session');
  return { byteSize, sha256: hash.digest('hex'), snapshotAt: new Date().toISOString() };
}

export async function sessionDownloadExport(
  payload: Record<string, unknown>,
  locateSource: (target: string) => string | ((signal: AbortSignal) => Promise<string>),
): Promise<ActionResult> {
  try {
    const operation = String(payload.operation);
    const exportId = String(payload.exportId ?? '');
    const dir = directory(exportId);
    for (const key of ['chatId', 'taskId', 'sessionId'] as const) {
      if (!ID.test(String(payload[key] ?? ''))) throw new Error(`invalid ${key}`);
    }
    const scope = {
      chatId: String(payload.chatId), taskId: String(payload.taskId),
      sessionId: String(payload.sessionId), provider: String(payload.provider),
      ...(payload.provider === 'dsh' ? { format: 'dsh-bundle-v1' } : {}),
    };
    if (operation === 'download-cleanup' && payload.revoke === true && !fs.existsSync(dir)) {
      startSessionDownloadCleanup();
      cancel(dir, { ...scope, exportId, status: 'cancelled', createdAt: new Date().toISOString(), expiresAt: Date.now() + TTL });
      return { ok: true, type: TYPE, result: { exportId, cleaned: true, revoked: true } };
    }
    if (operation === 'download-init' && !fs.existsSync(dir)) {
      startSessionDownloadCleanup();
      const source = locateSource(path.join(dir, 'session.jsonl'));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const state: ExportState = {
        ...scope, exportId, status: 'preparing', createdAt: new Date().toISOString(), expiresAt: Date.now() + TTL,
      };
      save(dir, state);
      const controller = new AbortController();
      jobs.set(dir, controller);
      const queueRoot = root();
      const previous = queues.get(queueRoot) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(() => snapshot(dir, source, state, controller.signal));
      queues.set(queueRoot, next);
      void next.catch(() => {}).finally(() => {
        if (queues.get(queueRoot) === next) queues.delete(queueRoot);
      });
      return { ok: true, type: TYPE, result: state };
    }
    const state = load(dir);
    if (Object.entries(scope).some(([key, value]) => state[key as keyof ExportState] !== value)) {
      throw new Error('export does not belong to this chat session');
    }
    if (state.expiresAt <= Date.now()) {
      remove(dir);
      throw new Error('export not found or expired');
    }
    if (state.status === 'cancelled') {
      if (operation !== 'download-cleanup') throw new Error('export was cancelled');
      return { ok: true, type: TYPE, result: { exportId, cleaned: true, revoked: true } };
    }
    if (operation === 'download-cleanup') {
      if (payload.revoke === true) {
        cancel(dir, state);
        return { ok: true, type: TYPE, result: { exportId, cleaned: true, revoked: true } };
      }
      remove(dir);
      return { ok: true, type: TYPE, result: { exportId, cleaned: true } };
    }
    if (state.status === 'preparing' && !jobs.has(dir)) {
      state.status = 'failed';
      state.error = 'Agent restarted while preparing export';
      save(dir, state);
    }
    // Keep actively polled/read exports alive, including long-running downloads.
    if (state.expiresAt - Date.now() < TTL / 2) {
      state.expiresAt = Date.now() + TTL;
      save(dir, state);
    }
    if (operation === 'download-init' || operation === 'download-status') {
      return { ok: true, type: TYPE, result: state };
    }
    if (operation !== 'download-read') throw new Error('unsupported download operation');
    if (state.status !== 'ready') throw new Error('export is not ready');
    const offset = Number(payload.offset);
    const length = Number(payload.length);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= state.byteSize!
      || !Number.isSafeInteger(length) || length <= 0 || length > 1024 * 1024) throw new Error('invalid read range');
    const file = await fs.promises.open(path.join(dir, 'session.jsonl'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const data = Buffer.alloc(Math.min(length, state.byteSize! - offset));
      const { bytesRead } = await file.read(data, 0, data.length, offset);
      if (bytesRead !== data.length) throw new Error('export snapshot was truncated');
      return { ok: true, type: TYPE, result: { exportId, offset, dataBase64: data.toString('base64') } };
    } finally {
      await file.close();
    }
  } catch (error) {
    return { ok: false, type: TYPE, error: error instanceof Error ? error.message : String(error) };
  }
}
