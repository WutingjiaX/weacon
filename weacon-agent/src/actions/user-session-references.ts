import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { weaconHome, chatSessionsRoot, tasksRoot } from '../identity.js';
import { captureForkSource } from './session-fork-snapshot.js';
import { sha256SessionFile } from './session-file-io.js';
import type { ActionResult } from './index.js';

export interface UserSessionMention { kind: 'user'; userId: string; referenceId: string; label?: string }
export interface UserReferenceScope { taskId: string; chatId: string }
const SAFE_ID = /^[A-Za-z0-9_-]{8,128}$/;
const queues = new Map<string, Promise<ActionResult>>();
const activeArchives = new Set<string>();
function id(value: unknown, name: string): string {
  const result = String(value ?? '').trim();
  if (!SAFE_ID.test(result)) throw new Error(`invalid ${name}`);
  return result;
}
function stateRoot(taskId: string): string { return path.join(weaconHome(), 'user-reference-tombstones', id(taskId, 'taskId')); }
function marker(scope: UserReferenceScope, referenceId?: string, sourceChatId?: string): string {
  return path.join(stateRoot(scope.taskId), referenceId ? `${id(scope.chatId, 'chatId')}.${id(referenceId, 'referenceId')}${sourceChatId ? `.${id(sourceChatId, 'sourceChatId')}` : ''}.deleted` : `${id(scope.chatId, 'chatId')}.deleted`);
}
function mark(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, '', { mode: 0o600 });
}
function assertLive(scope: UserReferenceScope, referenceId: string, sourceChatId?: string): void {
  if ([path.join(stateRoot(scope.taskId), 'task.deleted'), path.join(stateRoot(scope.taskId), 'task.archiving.json'), marker(scope), marker(scope, referenceId), ...(sourceChatId ? [marker(scope, referenceId, sourceChatId)] : [])].some((file) => fs.existsSync(file))) throw new Error('user reference was cancelled or deleted');
  if (!fs.existsSync(path.join(tasksRoot(), scope.taskId, 'worktree'))) throw new Error('task worktree is missing');
}
/** Register before the first await, including queued init and fork destinations. */
function rememberReference(scope: UserReferenceScope, referenceId: string): void {
  assertLive(scope, referenceId);
  mark(path.join(stateRoot(scope.taskId), `${scope.chatId}.${referenceId}.known`));
}
function knownWorktreeRoots(taskId: string): string[] {
  const roots = new Set<string>();
  const worktree = path.join(tasksRoot(), id(taskId, 'taskId'), 'worktree');
  if (fs.existsSync(worktree)) roots.add(fs.realpathSync(worktree));
  const locator = path.join(stateRoot(taskId), 'worktree.json');
  if (fs.existsSync(locator)) {
    const saved = readJson(locator).worktree;
    if (typeof saved === 'string') {
      const relative = path.relative(fs.realpathSync(weaconHome()), saved);
      if ((relative === `tasks/${taskId}/worktree` || /^feature\/\d+\/chat$/.test(relative)) && fs.existsSync(saved)) roots.add(saved);
    }
  }
  return [...roots];
}
function ownsScope(directory: string, scope: UserReferenceScope): boolean {
  const file = path.join(directory, '.scope.json');
  if (!fs.existsSync(file)) return false;
  try {
    const stored = readJson(file);
    return stored.taskId === scope.taskId && stored.chatId === scope.chatId;
  } catch { return false; }
}
/** Resolve only controlled descendants; feature tasks can share the worktree symlink target. */
function root(scope: UserReferenceScope, create = false): string {
  const worktree = path.join(tasksRoot(), id(scope.taskId, 'taskId'), 'worktree');
  if (!fs.existsSync(worktree)) throw new Error('task worktree is missing');
  const worktreeRoot = fs.realpathSync(worktree);
  let current = worktreeRoot;
  for (const part of ['.weacon-context', 'user-sessions', id(scope.chatId, 'chatId')]) {
    current = path.join(current, part);
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe user reference directory');
    } else if (create) fs.mkdirSync(current, { mode: 0o700 });
  }
  if (fs.existsSync(path.join(current, '.scope.json')) && !ownsScope(current, scope)) throw new Error('user reference scope mismatch');
  if (create) {
    writeJson(path.join(current, '.scope.json'), scope);
    fs.mkdirSync(stateRoot(scope.taskId), { recursive: true, mode: 0o700 });
    writeJson(path.join(stateRoot(scope.taskId), 'worktree.json'), { worktree: worktreeRoot });
  }
  return current;
}
function referenceDir(scope: UserReferenceScope, referenceId: string, staging = false): string {
  const result = path.join(root(scope), `${id(referenceId, 'referenceId')}${staging ? '.staging' : ''}`);
  if (fs.existsSync(result) && (fs.lstatSync(result).isSymbolicLink() || !fs.lstatSync(result).isDirectory())) throw new Error('unsafe user reference directory');
  return result;
}
function readJson(file: string): Record<string, unknown> {
  if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) throw new Error('invalid user reference metadata');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}
function writeJson(file: string, value: unknown): void {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temp, file);
}
function removeScope(scope: UserReferenceScope, referenceId?: string): void {
  // Never create a missing worktree; a persisted locator handles detached feature symlinks.
  for (const worktree of knownWorktreeRoots(scope.taskId)) {
    const context = path.join(worktree, '.weacon-context');
    const sessions = path.join(context, 'user-sessions');
    const directory = path.join(sessions, id(scope.chatId, 'chatId'));
    for (const candidate of [context, sessions, directory]) if (fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink()) throw new Error('unsafe user reference directory');
    if (!fs.existsSync(directory) || !ownsScope(directory, scope)) continue;
    if (referenceId) {
      for (const suffix of ['', '.staging']) fs.rmSync(path.join(directory, `${id(referenceId, 'referenceId')}${suffix}`), { recursive: true, force: true });
    } else fs.rmSync(directory, { recursive: true, force: true });
  }
}
export function cleanupChatUserReferences(taskId: string, chatId: string): void {
  const scope = { taskId: id(taskId, 'taskId'), chatId: id(chatId, 'chatId') };
  mark(marker(scope));
  removeScope(scope);
}
export function cleanupTaskUserReferences(taskId: string): void {
  id(taskId, 'taskId');
  mark(path.join(stateRoot(taskId), 'task.deleted'));
  removeTaskUserReferences(taskId);
}
function removeTaskUserReferences(taskId: string): void {
  const state = stateRoot(taskId);
  if (fs.existsSync(state)) for (const name of fs.readdirSync(state)) {
    const parts = name.split('.');
    if (parts.length === 3 && parts[2] === 'known' && SAFE_ID.test(parts[0]) && SAFE_ID.test(parts[1])) mark(marker({ taskId, chatId: parts[0] }, parts[1]));
  }
  for (const worktree of knownWorktreeRoots(taskId)) {
    const context = path.join(worktree, '.weacon-context');
    const sessions = path.join(context, 'user-sessions');
    if (!fs.existsSync(sessions)) continue;
    for (const candidate of [context, sessions]) if (fs.lstatSync(candidate).isSymbolicLink()) throw new Error('unsafe user reference directory');
    for (const chat of fs.readdirSync(sessions, { withFileTypes: true })) {
      if (!chat.isDirectory() || !SAFE_ID.test(chat.name)) continue;
      const scope = { taskId, chatId: chat.name };
      const directory = path.join(sessions, chat.name);
      if (!ownsScope(directory, scope)) continue;
      // Also fence bundles created before the durable known-reference registry.
      for (const reference of fs.readdirSync(directory, { withFileTypes: true })) {
        const referenceId = reference.name.replace(/\.staging$/, '');
        if (reference.isDirectory() && SAFE_ID.test(referenceId)) mark(marker(scope, referenceId));
      }
      removeScope(scope);
    }
  }
}
export function beginTaskUserReferenceArchive(taskId: string): void {
  const file = path.join(stateRoot(taskId), 'task.archiving.json');
  if (!fs.existsSync(file)) writeJsonWithDirectory(file, { phase: 'preparing' });
  activeArchives.add(taskId);
  removeTaskUserReferences(taskId);
}
function writeJsonWithDirectory(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeJson(file, value);
}
/** Persist before any worktree removal; a partial archive must remain fenced. */
export function markTaskUserReferenceArchiveDestructive(taskId: string): void {
  writeJsonWithDirectory(path.join(stateRoot(taskId), 'task.archiving.json'), { phase: 'destructive' });
}
function recoverTaskUserReferenceArchive(taskId: string): boolean {
  const file = path.join(stateRoot(taskId), 'task.archiving.json');
  if (!fs.existsSync(file) || fs.existsSync(path.join(stateRoot(taskId), 'task.deleted')) || readJson(file).phase !== 'preparing' || !fs.existsSync(path.join(tasksRoot(), taskId, 'worktree'))) return false;
  removeTaskUserReferences(taskId);
  // A preflight-only snapshot may no longer describe the resumed workspace.
  fs.rmSync(path.join(tasksRoot(), taskId, 'archive-worktree-commits.json'), { force: true });
  fs.rmSync(file);
  return true;
}
export function endTaskUserReferenceArchive(taskId: string, completed: boolean): void {
  try {
    if (completed) {
      cleanupTaskUserReferences(taskId);
      fs.rmSync(path.join(stateRoot(taskId), 'task.archiving.json'), { force: true });
    } else recoverTaskUserReferenceArchive(taskId);
  } finally { activeArchives.delete(taskId); }
}
export function resolveUserSessionMention(mention: UserSessionMention, scope?: UserReferenceScope): string {
  if (!scope) throw new Error('user reference requires a consuming chat scope');
  id(scope.taskId, 'taskId'); id(scope.chatId, 'chatId');
  const referenceId = id(mention.referenceId, 'referenceId');
  assertLive(scope, referenceId);
  const directory = referenceDir(scope, referenceId);
  const file = path.join(directory, 'manifest.json');
  const manifest = readJson(file);
  if (manifest.userId !== mention.userId || manifest.referenceId !== referenceId || manifest.chatId !== scope.chatId || manifest.taskId !== scope.taskId) throw new Error('user reference scope mismatch');
  if (!Array.isArray(manifest.sessions) || !manifest.sessions.length) throw new Error('user reference is empty');
  for (const raw of manifest.sessions) {
    const row = raw as Record<string, unknown>;
    const sourceChatId = id(row.sourceChatId ?? row.chatId, 'sourceChatId');
    assertLive(scope, referenceId, sourceChatId);
    const sourceDirectory = path.join(directory, sourceChatId);
    if (!fs.existsSync(sourceDirectory) || !fs.lstatSync(sourceDirectory).isDirectory() || fs.lstatSync(sourceDirectory).isSymbolicLink()) throw new Error('unsafe user reference session directory');
    const session = path.join(sourceDirectory, 'session.jsonl');
    if (!fs.existsSync(session) || !fs.lstatSync(session).isFile() || fs.lstatSync(session).isSymbolicLink()) throw new Error('user reference session is missing');
  }
  return file;
}
/** Scope-derived directories for CLI workspace access, including references from earlier turns. */
export function readableUserReferenceDirectories(scope: UserReferenceScope): string[] {
  id(scope.taskId, 'taskId'); id(scope.chatId, 'chatId');
  if (!fs.existsSync(path.join(tasksRoot(), scope.taskId, 'worktree'))) return [];
  const directory = root(scope);
  if (!fs.existsSync(directory) || !ownsScope(directory, scope)) return [];
  const directories: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
    const file = path.join(referenceDir(scope, entry.name), 'manifest.json');
    if (!fs.existsSync(file)) continue;
    try {
      const manifest = readJson(file);
      resolveUserSessionMention({ kind: 'user', userId: String(manifest.userId), referenceId: entry.name }, scope);
      directories.push(fs.realpathSync(path.dirname(file)));
    } catch { /* invalidated or malformed historical references grant no directory access */ }
  }
  return directories;
}
export function userReferenceTransfer(payload: Record<string, unknown>): Promise<ActionResult> {
  const type = 'chat-session-transfer';
  try {
    const scope = { taskId: id(payload.taskId, 'taskId'), chatId: id(payload.chatId, 'chatId') };
    const operation = String(payload.operation);
    const referenceId = payload.referenceId == null ? undefined : id(payload.referenceId, 'referenceId');
    // Persist the fence before awaiting queued copies. A late materialize can never revive files.
    if (operation === 'user-reference-cleanup') mark(marker(scope, referenceId));
    if (operation === 'user-reference-invalidate-source') {
      if (!referenceId) throw new Error('missing referenceId');
      mark(marker(scope, referenceId, id(payload.sourceChatId, 'sourceChatId')));
    }
    if (referenceId && operation !== 'user-reference-cleanup' && operation !== 'user-reference-invalidate-source') rememberReference(scope, referenceId);
    const key = `${weaconHome()}/${scope.taskId}`;
    const next = (queues.get(key) ?? Promise.resolve()).then(async () => {
      try {
        const result = await transfer(payload, scope, referenceId);
        return { ok: true, type, result } as ActionResult;
      } catch (error) { return { ok: false, type, error: `${type}: ${error instanceof Error ? error.message : String(error)}` } as ActionResult; }
    });
    queues.set(key, next);
    void next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
    return next;
  } catch (error) { return Promise.resolve({ ok: false, type, error: error instanceof Error ? error.message : String(error) }); }
}
async function transfer(payload: Record<string, unknown>, scope: UserReferenceScope, referenceId?: string): Promise<Record<string, unknown>> {
  const operation = String(payload.operation);
  if (operation === 'user-reference-cleanup') {
    removeScope(scope, referenceId);
    return { ...scope, referenceId, cleaned: true };
  }
  if (!referenceId) throw new Error('missing referenceId');
  if (operation === 'user-reference-invalidate-source') {
    // Invalidate the entire bundle: an incomplete collection must never look complete to a turn.
    mark(marker(scope, referenceId));
    removeScope(scope, referenceId);
    return { ...scope, referenceId, invalidated: true };
  }
  assertLive(scope, referenceId);
  if (operation === 'user-reference-init') {
    root(scope, true);
    const ready = referenceDir(scope, referenceId);
    if (fs.existsSync(path.join(ready, 'manifest.json'))) return { ...scope, referenceId, status: 'ready', manifestPath: path.join(ready, 'manifest.json') };
    const staging = referenceDir(scope, referenceId, true);
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    return { ...scope, referenceId, status: 'preparing' };
  }
  if (operation === 'user-reference-status') {
    const pending = referenceDir(scope, referenceId, true);
    if (fs.existsSync(pending)) fs.utimesSync(pending, new Date(), new Date());
    const ready = referenceDir(scope, referenceId);
    return { ...scope, referenceId, status: fs.existsSync(path.join(ready, 'manifest.json')) ? 'ready' : fs.existsSync(referenceDir(scope, referenceId, true)) ? 'preparing' : 'missing' };
  }
  const staging = referenceDir(scope, referenceId, true);
  const ready = referenceDir(scope, referenceId);
  if (operation === 'user-reference-materialize') {
    const sourceChatId = id(payload.sourceChatId, 'sourceChatId');
    assertLive(scope, referenceId, sourceChatId);
    if (!fs.existsSync(staging)) throw new Error('user reference is not prepared');
    const transferId = id(payload.transferId, 'transferId');
    const transferRoot = path.join(chatSessionsRoot(), transferId);
    const meta = readJson(path.join(transferRoot, 'transfer.json'));
    const expected = payload.metadata as Record<string, unknown> | undefined;
    if (meta.status !== 'ready' || !expected || meta.sha256 !== expected.sha256 || meta.byteSize !== expected.byteSize || meta.provider !== expected.provider) throw new Error('user reference transfer metadata mismatch');
    const source = path.join(transferRoot, 'files', 'session.jsonl');
    if (!fs.lstatSync(source).isFile() || fs.lstatSync(source).isSymbolicLink()) throw new Error('invalid downloaded session');
    const targetDir = path.join(staging, sourceChatId);
    if (fs.existsSync(targetDir) && fs.lstatSync(targetDir).isSymbolicLink()) throw new Error('unsafe session directory');
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const target = path.join(targetDir, 'session.jsonl');
    const temp = `${target}.${crypto.randomUUID()}.part`;
    try {
      await fs.promises.copyFile(source, temp);
      await fs.promises.chmod(temp, 0o600);
      if ((await fs.promises.stat(temp)).size !== meta.byteSize || await sha256SessionFile(temp) !== meta.sha256) throw new Error('user reference session checksum mismatch');
      assertLive(scope, referenceId, sourceChatId);
      fs.renameSync(temp, target);
      writeJson(path.join(targetDir, 'metadata.json'), { ...expected, sourceChatId, relativePath: `${sourceChatId}/session.jsonl` });
    } finally { await fs.promises.rm(temp, { force: true }); }
    return { ...scope, referenceId, sourceChatId, relativePath: `${sourceChatId}/session.jsonl`, byteSize: meta.byteSize, sha256: meta.sha256, snapshotAt: expected.snapshotAt ?? new Date().toISOString() };
  }
  if (operation === 'user-reference-publish') {
    const manifest = payload.manifest as Record<string, unknown>;
    if (!manifest || typeof manifest.userId !== 'string' || !manifest.userId || !Array.isArray(manifest.sessions) || !manifest.sessions.length) throw new Error('invalid user reference manifest');
    const directory = fs.existsSync(staging) ? staging : ready;
    const seen = new Set<string>();
    const sessions = manifest.sessions.map((raw) => {
      const item = raw as Record<string, unknown>;
      const sourceChatId = id(item.sourceChatId ?? item.chatId, 'sourceChatId');
      assertLive(scope, referenceId, sourceChatId);
      if (seen.has(sourceChatId)) throw new Error('duplicate source session');
      seen.add(sourceChatId);
      const metadata = readJson(path.join(directory, sourceChatId, 'metadata.json'));
      if (!fs.existsSync(path.join(directory, sourceChatId, 'session.jsonl'))) throw new Error('user reference session missing');
      return { ...item, ...metadata, sourceChatId, relativePath: `${sourceChatId}/session.jsonl` };
    });
    if (fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length !== seen.size) throw new Error('user reference manifest does not match downloaded sessions');
    assertLive(scope, referenceId);
    if (directory === ready) return { ...scope, referenceId, status: 'ready', manifestPath: path.join(ready, 'manifest.json') };
    writeJson(path.join(staging, 'manifest.json'), { ...manifest, ...scope, referenceId, sessions });
    fs.renameSync(staging, ready);
    return { ...scope, referenceId, status: 'ready', manifestPath: path.join(ready, 'manifest.json') };
  }
  throw new Error(`unsupported user reference operation: ${operation}`);
}

let cleanupTimer: ReturnType<typeof setInterval> | undefined;
/** Retry tombstoned cleanup after crashes; expire abandoned staging after 24h without activity. */
export function cleanupUserSessionReferences(now = Date.now()): void {
  const taskIds = new Set<string>();
  for (const parent of [tasksRoot(), path.join(weaconHome(), 'user-reference-tombstones')]) {
    if (fs.existsSync(parent)) for (const task of fs.readdirSync(parent, { withFileTypes: true })) if (task.isDirectory() && SAFE_ID.test(task.name)) taskIds.add(task.name);
  }
  for (const taskId of taskIds) {
    if (activeArchives.has(taskId)) continue;
    if (queues.has(`${weaconHome()}/${taskId}`)) continue;
    if (fs.existsSync(path.join(stateRoot(taskId), 'task.archiving.json'))) {
      if (!recoverTaskUserReferenceArchive(taskId)) removeTaskUserReferences(taskId);
    }
    if (fs.existsSync(path.join(stateRoot(taskId), 'task.deleted'))) { cleanupTaskUserReferences(taskId); continue; }
    for (const worktree of knownWorktreeRoots(taskId)) {
      const context = path.join(worktree, '.weacon-context');
      const sessions = path.join(context, 'user-sessions');
      if (!fs.existsSync(sessions) || fs.lstatSync(context).isSymbolicLink() || fs.lstatSync(sessions).isSymbolicLink()) continue;
      for (const chat of fs.readdirSync(sessions, { withFileTypes: true })) {
        if (!chat.isDirectory() || !SAFE_ID.test(chat.name)) continue;
        const scope = { taskId, chatId: chat.name };
        const directory = path.join(sessions, chat.name);
        if (!ownsScope(directory, scope)) continue;
        if (fs.existsSync(marker(scope))) { removeScope(scope); continue; }
        for (const reference of fs.readdirSync(directory, { withFileTypes: true })) {
          if (!reference.isDirectory()) continue;
          const referenceId = reference.name.replace(/\.staging$/, '');
          if (!SAFE_ID.test(referenceId)) continue;
          const expired = reference.name.endsWith('.staging') && now - fs.statSync(path.join(directory, reference.name)).mtimeMs > 24 * 60 * 60 * 1000;
          const tombstones = fs.existsSync(stateRoot(taskId)) ? fs.readdirSync(stateRoot(taskId)) : [];
          const invalidatedSource = tombstones.some((name) => name.startsWith(`${scope.chatId}.${referenceId}.`) && name.endsWith('.deleted'));
          if (expired || invalidatedSource || fs.existsSync(marker(scope, referenceId))) { mark(marker(scope, referenceId)); removeScope(scope, referenceId); }
        }
      }
    }
  }
}
export function startUserSessionReferenceCleanup(): void {
  if (cleanupTimer) return;
  try { cleanupUserSessionReferences(); } catch { /* cleanup cannot prevent Agent startup */ }
  cleanupTimer = setInterval(() => {
    try { cleanupUserSessionReferences(); } catch { /* persistent fences allow the next sweep to retry */ }
  }, 60_000);
  cleanupTimer.unref();
}


export interface ForkUserReferenceSelection {
  sourceReferenceId: string;
  targetReferenceId: string;
  userId: string;
}
/** Platform freezes identities only; paths and file metadata always come from scoped manifests. */
export function parseForkUserReferenceSelection(value: unknown, newChatId: string): ForkUserReferenceSelection[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('invalid fork user reference selection');
  const seen = new Set<string>();
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid fork user reference selection');
    const row = raw as Record<string, unknown>;
    const sourceReferenceId = id(row.sourceReferenceId, 'sourceReferenceId');
    const targetReferenceId = id(row.targetReferenceId, 'targetReferenceId');
    if (seen.has(sourceReferenceId) || targetReferenceId !== forkReferenceId(newChatId, sourceReferenceId) || typeof row.userId !== 'string' || !row.userId) throw new Error('invalid fork user reference identity');
    seen.add(sourceReferenceId);
    return { sourceReferenceId, targetReferenceId, userId: row.userId };
  });
}
export interface ForkUserReferenceMapping {
  sourceReferenceId: string;
  targetReferenceId: string;
  userId: string;
  label: string;
  requirementId: unknown;
  manifestPath: string;
  sessions: Array<Record<string, unknown>>;
}
export function forkUserReferenceRoot(taskId: string, chatId: string): string {
  const worktree = path.join(tasksRoot(), id(taskId, 'taskId'), 'worktree');
  return fs.existsSync(worktree) ? root({ taskId, chatId }) : path.join(worktree, '.weacon-context', 'user-sessions', id(chatId, 'chatId'));
}
/** Only fork-owned destinations are removed here; no cancellation fence is created on rollback. */
export function discardForkUserReferences(taskId: string, chatId: string): void {
  removeScope({ taskId, chatId });
}
function forkReferenceId(newChatId: string, referenceId: string): string {
  const bytes = crypto.createHash('sha256').update(`weacon-user-reference-fork:${newChatId}:${referenceId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/** Capture immutable reference files before the fork's first await, just like native history. */
export function captureUserReferencesForFork(taskId: string, chatId: string, newChatId: string, frozen?: ForkUserReferenceSelection[]) {
  const sourceScope = { taskId: id(taskId, 'taskId'), chatId: id(chatId, 'chatId') };
  const targetScope = { taskId, chatId: id(newChatId, 'newChatId') };
  const sourceRoot = forkUserReferenceRoot(taskId, chatId);
  const selected = parseForkUserReferenceSelection(frozen, newChatId);
  const authorized = selected ? new Map(selected.map((row) => [row.sourceReferenceId, row])) : undefined;
  const mappings: ForkUserReferenceMapping[] = [];
  const captured: Array<{ source: ReturnType<typeof captureForkSource>; mapping: ForkUserReferenceMapping; sourceChatId: string; metadata: Record<string, unknown> }> = [];
  const close = () => { for (const row of captured.splice(0)) row.source.close(); };
  try {
    const entries = selected ? selected.map((row) => ({ name: row.sourceReferenceId, isDirectory: () => true })) : fs.existsSync(sourceRoot) ? fs.readdirSync(sourceRoot, { withFileTypes: true }) : [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
      const manifestFile = path.join(referenceDir(sourceScope, entry.name), 'manifest.json');
      if (!fs.existsSync(manifestFile)) { if (selected) throw new Error('selected fork user reference is not ready'); else continue; }
      const manifest = readJson(manifestFile);
      if (authorized && manifest.userId !== authorized.get(entry.name)?.userId) throw new Error('fork user reference user mismatch');
      resolveUserSessionMention({ kind: 'user', userId: String(manifest.userId), referenceId: entry.name }, sourceScope);
      const targetReferenceId = forkReferenceId(newChatId, entry.name);
      rememberReference(targetScope, targetReferenceId);
      const mapping: ForkUserReferenceMapping = {
        sourceReferenceId: entry.name, targetReferenceId, userId: String(manifest.userId),
        label: String(manifest.userName ?? manifest.label ?? ''), requirementId: manifest.requirementId,
        manifestPath: path.join(root(targetScope), targetReferenceId, 'manifest.json'),
        sessions: (manifest.sessions as Array<Record<string, unknown>>).map((row) => ({ ...row })),
      };
      mappings.push(mapping);
      for (const metadata of mapping.sessions) {
        const sourceChatId = id(metadata.sourceChatId ?? metadata.chatId, 'sourceChatId');
        const sessionRoot = path.join(referenceDir(sourceScope, entry.name), sourceChatId);
        if (fs.lstatSync(sessionRoot).isSymbolicLink()) throw new Error('unsafe user reference directory');
        captured.push({ source: captureForkSource(path.join(sessionRoot, 'session.jsonl')), mapping, sourceChatId, metadata });
      }
    }
  } catch (error) { close(); throw error; }
  return {
    mappings,
    replacements: mappings.map((mapping) => [mapping.sourceReferenceId, mapping.targetReferenceId] as [string, string]),
    close,
    async prepare(stage: string): Promise<void> {
      for (const row of captured) {
        const directory = path.join(stage, row.mapping.targetReferenceId, row.sourceChatId);
        await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
        const output = await fs.promises.open(path.join(directory, 'session.jsonl'), 'wx', 0o600);
        const hash = crypto.createHash('sha256');
        let bytes = 0;
        try {
          if (row.source.byteSize) {
            const input = fs.createReadStream('', { fd: row.source.fd, autoClose: false, start: 0, end: row.source.byteSize - 1, highWaterMark: 256 * 1024 });
            for await (const chunk of input) { bytes += chunk.length; hash.update(chunk); await output.writeFile(chunk); }
          }
          if (bytes !== row.source.byteSize || bytes !== row.metadata.byteSize || hash.digest('hex') !== row.metadata.sha256) throw new Error('fork user reference checksum mismatch');
        } finally { await output.close(); }
        writeJson(path.join(directory, 'metadata.json'), row.metadata);
      }
      for (const mapping of mappings) writeJson(path.join(stage, mapping.targetReferenceId, 'manifest.json'), {
        userId: mapping.userId, userName: mapping.label, requirementId: mapping.requirementId,
        taskId, targetTaskId: taskId, chatId: newChatId, targetChatId: newChatId,
        referenceId: mapping.targetReferenceId, sessions: mapping.sessions,
        inheritedFrom: { chatId, referenceId: mapping.sourceReferenceId },
      });
    },
    validate(): void {
      for (const mapping of mappings) resolveUserSessionMention({ kind: 'user', userId: mapping.userId, referenceId: mapping.targetReferenceId }, targetScope);
    },
    publish(stage: string): void {
      if (!mappings.length) return;
      for (const mapping of mappings) assertLive(targetScope, mapping.targetReferenceId);
      root(targetScope, true);
      for (const mapping of mappings) {
        const destination = referenceDir(targetScope, mapping.targetReferenceId);
        if (fs.existsSync(destination)) throw new Error('fork user reference target already exists');
        fs.renameSync(path.join(stage, mapping.targetReferenceId), destination);
      }
    },
  };
}
