import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { weaconHome, getAgentId } from '../identity.js';
import { isLocalProvider, type LocalProvider } from './providers.js';
import type { HookRecord } from './locator.js';
import type { AntigravityActivity } from './native-antigravity.js';

export type { LocalProvider } from './providers.js';
export interface HomeRegistration { provider: LocalProvider; providerHome: string; realHome: string; providerHomeKey: string; bindingFingerprint: string; notificationsSince?: string }
export interface LocalLocator extends HomeRegistration {
  locatorId: string; sessionId: string; cwd: string; realCwd: string; sequence: number;
  nativeFile?: string; nativeDevice?: number; nativeInode?: number;
  initialBranch?: { branchKind: string; branchName: string; branchKey?: string; repoRoot?: string };
  nativeSize?: number; nativeMtime?: number; latestCwd?: string;
  taskId?: string; chatId?: string; folderId?: string;
  desktopRequestId?: string;
  awaitingUserQuery?: boolean;
  recentNativeEventIds?: string[];
  notifiedCompletionOffset?: number; lastNotifiedCompletionId?: string;
  lastNativeStopAt?: string;
  antigravityActivity?: AntigravityActivity;
  completionCursor?: {
    offset: number; answer: string; turnId: string; more?: boolean; completed?: boolean;
    dshOwnRows?: boolean;
    antigravityStopId?: string;
    pending?: { id: string; answer: string; offset: number; timestamp: number };
  };
}
let locatorCache: { root: string; version: string; values: Map<string, LocalLocator> } | undefined;
function locatorDirectoryVersion(root: string): string {
  const stat = fs.statSync(root, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
}
export function localChatsRoot(): string { return path.join(weaconHome(), 'local-chats'); }
export function privateDirectory(dir: string): string {
  const root = localChatsRoot();
  if (dir !== root && dir.startsWith(`${root}${path.sep}`)) privateDirectory(root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('unsafe local chats directory');
  fs.chmodSync(dir, 0o700);
  return dir;
}
export function atomicJson(file: string, value: unknown): void {
  privateDirectory(path.dirname(file));
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
}
/** Reuse the same event after an uncertain local broker acknowledgement. */
export function enqueueLocalObservation(record: HookRecord): boolean {
  const queue = privateDirectory(path.join(localChatsRoot(), 'queue'));
  const files = fs.readdirSync(queue);
  if (files.some((name) => name.endsWith(`-${record.eventId}.json`))) return true;
  if (files.length >= 10_000) return false;
  const target = path.join(queue, `${Date.parse(record.observedAt)}-${record.eventId}.json`);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(temporary, target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally { fs.rmSync(temporary, { force: true }); }
  return true;
}
export function readJson<T>(file: string): T | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch { return null; }
}
export function fingerprint(): string {
  return crypto.createHash('sha256').update(JSON.stringify([getAgentId(), process.env.WEACON_URL, process.env.WEACON_AUTH])).digest('hex');
}
export function homeKey(provider: LocalProvider, providerHome: string): string {
  return crypto.createHash('sha256').update(JSON.stringify([provider, providerHome])).digest('hex');
}
export function configFile(): string { return path.join(localChatsRoot(), 'installation.json'); }
/** A CLI can revoke collection while the resident Agent is offline. Read only its exact private manifest. */
function installerDisabled(row: HomeRegistration): boolean {
  if (!isLocalProvider(row.provider) || typeof row.providerHome !== 'string') return false;
  const root = path.join(weaconHome(), 'plugins');
  const name = `${row.provider}-${crypto.createHash('sha256').update(row.providerHome).digest('hex').slice(0, 16)}.json`;
  let fd: number | undefined;
  try {
    const directory = fs.lstatSync(root);
    if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077)
      || (process.getuid && directory.uid !== process.getuid())) return false;
    const file = path.join(root, name);
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size > 2 * 1024 * 1024 || (before.mode & 0o077)
      || (process.getuid && before.uid !== process.getuid())) return false;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino) return false;
    const marker = JSON.parse(fs.readFileSync(fd, 'utf8')) as Record<string, unknown>;
    return marker.managedBy === 'weacon-cli-plugin' && marker.version === 1 && marker.disabled === true
      && marker.provider === row.provider && marker.providerHome === row.providerHome
      && marker.bindingFingerprint === row.bindingFingerprint;
  } catch { return false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
export function homeRegistrations(): HomeRegistration[] {
  const rows = readJson<HomeRegistration[]>(configFile());
  return Array.isArray(rows) ? rows.filter((row) => row && !installerDisabled(row)) : [];
}
/** Initialize the notification baseline once for installations predating this feature. */
export function initializeNotificationTracking(): void {
  const rows = readJson<HomeRegistration[]>(configFile());
  if (!Array.isArray(rows)) return;
  const current = fingerprint();
  const missing = rows.filter((row) => row && row.bindingFingerprint === current && !row.notificationsSince);
  if (!missing.length) return;
  const since = new Date().toISOString();
  for (const row of missing) row.notificationsSince = since;
  atomicJson(configFile(), rows);
}
export function configureHome(provider: LocalProvider, providerHome: string, enabled: boolean): void {
  if (!isLocalProvider(provider) || !path.isAbsolute(providerHome) || providerHome.includes('\0')) throw new Error('invalid Provider Home');
  const normalized = path.normalize(providerHome);
  const previous = homeRegistrations().find((row) => row.provider === provider && row.providerHome === normalized && row.bindingFingerprint === fingerprint());
  const homes = homeRegistrations().filter((row) => row.provider !== provider || row.providerHome !== normalized);
  if (enabled) {
    const realHome = fs.realpathSync(normalized);
    if (!fs.statSync(realHome).isDirectory()) throw new Error('Provider Home is not a directory');
    homes.push({ provider, providerHome: normalized, realHome, providerHomeKey: homeKey(provider, normalized), bindingFingerprint: fingerprint(),
      notificationsSince: previous?.notificationsSince ?? new Date().toISOString() });
  }
  atomicJson(configFile(), homes);
}
export function locatorFile(locatorId: string): string {
  if (!/^[a-f0-9]{64}$/.test(locatorId)) throw new Error('invalid local locator');
  return path.join(localChatsRoot(), 'locators', `${locatorId}.json`);
}
export function saveLocator(value: LocalLocator): void {
  const file = locatorFile(value.locatorId);
  const current = readJson<LocalLocator>(file);
  if (current?.bindingFingerprint === value.bindingFingerprint && current.sessionId === value.sessionId) {
    // Native observation and activation may persist while the other is awaiting I/O.
    if (!value.chatId || value.chatId === current.chatId) {
      value.chatId ??= current.chatId;
      value.taskId ??= current.taskId;
      value.folderId ??= current.folderId;
    }
    value.sequence = Math.max(value.sequence, current.sequence);
  }
  atomicJson(file, value);
  if (locatorCache?.root === path.dirname(file)) {
    locatorCache.values.set(value.locatorId, value);
    locatorCache.version = locatorDirectoryVersion(locatorCache.root);
  }
}
export function readLocator(locatorId: string): LocalLocator {
  const value = readJson<LocalLocator>(locatorFile(locatorId));
  if (!value || value.locatorId !== locatorId || value.bindingFingerprint !== fingerprint()) throw new Error('local session binding is unavailable');
  return value;
}
export function findLocator(chatId: string): LocalLocator | null {
  if (!chatId) return null;
  return findLocalLocator((row) => row.chatId === chatId);
}
export function findSessionLocator(taskId: string, sessionId: string, provider: string): LocalLocator | null {
  return findLocalLocator((row) => row.taskId === taskId && row.sessionId === sessionId && row.provider === provider);
}
export function findTaskLocator(taskId: string): LocalLocator | null {
  if (!taskId) return null;
  return findLocalLocator((row) => {
    if (row.taskId !== taskId) return false;
    // A desktop launch attached to a managed Task receives folderId:null
    // (persisted as undefined). It owns that Chat/session only. Launches in
    // local branches have a folder; keep the Task fence for them and legacy rows.
    const mounted = row.chatId && row.desktopRequestId && row.folderId === undefined;
    return !mounted;
  });
}
function findLocalLocator(matches: (row: LocalLocator) => boolean): LocalLocator | null {
  let stale: LocalLocator | null = null;
  const current = fingerprint();
  for (const row of allLocalLocators()) {
    if (matches(row)) {
      if (row.bindingFingerprint === current) return row;
      stale ??= row; // Still fence managed fallback when only an old generation exists.
    }
  }
  return stale;
}
export function allLocalLocators(): LocalLocator[] {
  const root = path.join(localChatsRoot(), 'locators');
  try {
    const version = locatorDirectoryVersion(root);
    if (locatorCache?.root !== root || locatorCache.version !== version) {
      const rows = fs.readdirSync(root).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
        .map((name) => readJson<LocalLocator>(path.join(root, name))).filter((row): row is LocalLocator => Boolean(row));
      locatorCache = { root, version, values: new Map(rows.map((row) => [row.locatorId, row])) };
    }
    return [...locatorCache.values.values()];
  }
  catch { return []; }
}
