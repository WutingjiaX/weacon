import fs from 'node:fs';
import path from 'node:path';
import { weaconHome } from '../identity.js';

function marker(transferId: string): string {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(transferId)) throw new Error('invalid transfer id');
  return path.join(weaconHome(), 'session-transfer-tombstones', `${transferId}.revoked`);
}

/** A cancelled transfer id is single-use. Keep the fence outside the removable cache. */
export function revokeSessionTransfer(transferId: string): void {
  const file = marker(transferId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
}

export function assertSessionTransferActive(transferId: string): void {
  try { fs.lstatSync(marker(transferId)); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('session transfer was revoked; use a new transfer id');
}

interface TransferInboxEntry {
  action: { type?: string; actionType?: string; payload?: unknown; request?: unknown };
  state: string;
}
const TRANSFER_OPERATIONS = new Set(['download-read', 'export-init', 'export-read', 'upload-init', 'upload-chunk', 'upload-complete', 'materialize-feature']);

function inboxTransferId(entry: TransferInboxEntry): string | undefined {
  if ((entry.action.type ?? entry.action.actionType) !== 'chat-session-transfer') return undefined;
  const payload = (entry.action.payload ?? entry.action.request) as Record<string, unknown> | undefined;
  return payload && typeof payload === 'object' && TRANSFER_OPERATIONS.has(String(payload.operation))
    && typeof payload.chatId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(payload.chatId) ? payload.chatId : undefined;
}

/** Preserve the receipt identity, but never persist/replay cancelled session bytes. */
export function sanitizeRevokedTransferInboxEntry<T extends TransferInboxEntry>(entry: T): T {
  const action = entry.action;
  const transferId = inboxTransferId(entry);
  if (!transferId || !fs.existsSync(marker(transferId))) return entry;
  const payload = (action.payload ?? action.request) as Record<string, unknown> | undefined;
  const cleanPayload = { ...payload };
  delete cleanPayload.dataBase64;
  return {
    ...entry,
    action: { ...action, ...(action.type ? { payload: cleanPayload } : { request: cleanPayload }) },
    state: 'completed',
    result: { ok: false, type: 'chat-session-transfer', error: 'session transfer was revoked; use a new transfer id' },
    ...(action.type ? { responseStatus: 410, reported: false } : { status: 410 }),
  } as T;
}

/** Scope the staging filename so cancellation can remove even a crash-truncated JSON. */
export function writeTransferInboxEntry<T extends TransferInboxEntry>(target: string, entry: T): void {
  Object.assign(entry, sanitizeRevokedTransferInboxEntry(entry));
  const transferId = inboxTransferId(entry);
  const temporary = `${target}.${process.pid}${transferId ? `.${transferId}.transfer` : ''}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally { fs.rmSync(temporary, { force: true }); }
}

/** Called after fencing and before the cleanup ACK; both transports may have old receipts. */
export function scrubRevokedTransferInboxes(transferId: string): void {
  // Require the durable fence first. No ordinary cache cleanup may erase reliable delivery.
  if (!fs.existsSync(marker(transferId))) throw new Error('session transfer must be revoked before inbox cleanup');
  const staged = new RegExp(`^[A-Za-z0-9_-]{8,80}\\.json\\.\\d+\\.${transferId}\\.transfer\\.tmp$`);
  for (const directory of [path.join(weaconHome(), 'action-inbox'), path.join(weaconHome(), 'ws', 'inbox')]) {
    if (!fs.existsSync(directory)) continue;
    if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('unsafe session transfer inbox');
    for (const name of fs.readdirSync(directory)) {
      if (staged.test(name)) { fs.rmSync(path.join(directory, name), { force: true }); continue; }
      if (!name.endsWith('.json')) continue;
      const file = path.join(directory, name);
      if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) continue;
      let entry: TransferInboxEntry;
      try { entry = JSON.parse(fs.readFileSync(file, 'utf8')) as TransferInboxEntry; }
      catch { continue; } // Unrelated malformed receipts cannot be attributed safely.
      const payload = entry?.action?.payload ?? entry?.action?.request;
      if (!payload || typeof payload !== 'object' || (payload as { chatId?: unknown }).chatId !== transferId) continue;
      const clean = sanitizeRevokedTransferInboxEntry(entry);
      if (clean === entry) continue;
      writeTransferInboxEntry(file, clean);
    }
  }
}
