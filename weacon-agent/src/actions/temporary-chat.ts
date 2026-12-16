import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tasksRoot } from '../identity.js';

export interface TemporaryChatSystemPrompt { available: string; noSession: string; notFound: string; unavailable: string }
export interface TemporaryChatScope { taskId: string; chatId: string; generation: number; mainChatId?: string; mainSessionId?: string | null; systemPrompt?: TemporaryChatSystemPrompt | null }
export interface TemporaryChatManifest extends Omit<TemporaryChatScope, 'mainSessionId' | 'systemPrompt'> {
  version: 1;
  provider: 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh';
  state: 'ready' | 'resetting';
  requestId: string;
  previousChatId?: string;
  previousGeneration?: number;
  retiredChatIds: string[];
}
const scope = new AsyncLocalStorage<TemporaryChatScope>();
const inflight = new Map<string, number>();

function parseSystemPrompt(value: unknown): TemporaryChatSystemPrompt | null | undefined {
  if (value === undefined || value === null) return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid temporary systemPrompt');
  const record = value as Record<string, unknown>;
  const keys = ['available', 'noSession', 'notFound', 'unavailable'] as const;
  if (keys.some(key => typeof record[key] !== 'string')
    || keys.reduce((size, key) => size + Buffer.byteLength(record[key] as string, 'utf8'), 0) > 64 * 1024) throw new Error('invalid temporary systemPrompt');
  return { available: record.available as string, noSession: record.noSession as string, notFound: record.notFound as string, unavailable: record.unavailable as string };
}

export function temporaryChatRoot(taskId: string, mainChatId?: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error('invalid temporary taskId');
  const root = path.join(tasksRoot(), taskId, 'sessions', 'temporary');
  if (mainChatId === undefined) return root;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(mainChatId)) throw new Error('invalid temporary mainChatId');
  return path.join(root, 'chats', mainChatId);
}
export function readTemporaryChat(taskId: string, mainChatId?: string): TemporaryChatManifest | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(temporaryChatRoot(taskId, mainChatId), 'manifest.json'), 'utf8')) as TemporaryChatManifest;
    if (manifest.version !== 1 || manifest.taskId !== taskId || manifest.mainChatId !== mainChatId || !Number.isSafeInteger(manifest.generation)
      || manifest.generation < 1 || !['ready', 'resetting'].includes(manifest.state)
      || !Array.isArray(manifest.retiredChatIds)) throw new Error('invalid temporary chat manifest');
    return manifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export function writeTemporaryChat(manifest: TemporaryChatManifest): void {
  const root = temporaryChatRoot(manifest.taskId, manifest.mainChatId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Index before publication: a crash is fail-closed, never an ordinary Chat fallback.
  for (const chatId of [manifest.chatId, ...manifest.retiredChatIds]) {
    const file = temporaryIndexFile(manifest.taskId, chatId);
    const legacy = manifest.mainChatId === undefined ? null : readTemporaryChat(manifest.taskId);
    if (legacy && (legacy.chatId === chatId || legacy.retiredChatIds.includes(chatId))) throw new Error('temporary Chat belongs to legacy Task slot');
    const existing = indexedTemporaryChat(manifest.taskId, chatId);
    if (existing && existing.mainChatId !== manifest.mainChatId) throw new Error('temporary Chat belongs to another main Chat');
    atomicWrite(file, { mainChatId: manifest.mainChatId ?? null });
  }
  const file = path.join(root, 'manifest.json');
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(manifest)}\n`); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    const dir = fs.openSync(root, 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { fs.rmSync(temporary, { force: true }); }
}
export function assertTemporaryChatActive(): void {
  const current = scope.getStore();
  if (!current) return;
  const manifest = readTemporaryChat(current.taskId, current.mainChatId);
  if (temporaryMainDeleted(current.taskId, current.mainChatId) || !manifest || manifest.state !== 'ready' || manifest.chatId !== current.chatId || manifest.generation !== current.generation) {
    throw new Error('TEMPORARY_CHAT_REPLACED: 临时对话已被新建操作替换，请刷新后重试');
  }
}
export function temporaryChatIsActive(): boolean {
  try { assertTemporaryChatActive(); return true; } catch { return false; }
}
export function temporaryProviderHome(taskId: string, provider: string): string | null {
  const current = scope.getStore();
  if (!current) return null;
  assertTemporaryChatActive();
  if (current.taskId !== taskId || !['claude', 'codex', 'traex', 'pi', 'dsh', 'dsh-metadata'].includes(provider)) throw new Error('temporary chat provider scope mismatch');
  return path.join(temporaryChatRoot(taskId, current.mainChatId), 'current', provider);
}
export function currentTemporaryChatScope(): TemporaryChatScope | undefined { return scope.getStore(); }
export function isTemporaryChatScope(): boolean { return Boolean(scope.getStore()); }

/** Keep accepted setup/read requests alive until reset can safely stop their runtime. */
export async function withTemporaryChatAction<T>(type: string, payload: Record<string, unknown>, action: () => Promise<T>): Promise<T> {
  const taskId = String(payload.taskId ?? '');
  const chatId = String(payload.chatId ?? '');
  const input = payload.temporaryChat;
  if (input === undefined && !chatId) return action();
  const mainChatId = input && typeof input === 'object' ? (input as Record<string, unknown>).mainChatId : undefined;
  if (mainChatId !== undefined && (typeof mainChatId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(mainChatId))) throw new Error('invalid temporary mainChatId');
  const mainSessionId = input && typeof input === 'object' ? (input as Record<string, unknown>).mainSessionId : undefined;
  if (mainSessionId !== undefined && (mainChatId === undefined || (mainSessionId !== null
    && (typeof mainSessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(mainSessionId))))) throw new Error('invalid temporary mainSessionId');
  const systemPrompt = parseSystemPrompt(input && typeof input === 'object' ? (input as Record<string, unknown>).systemPrompt : undefined);
  const indexed = taskId && chatId ? indexedTemporaryChat(taskId, chatId) : null;
  const manifest = taskId ? readTemporaryChat(taskId, mainChatId as string | undefined) : null;
  if (input === undefined) {
    const ownedManifest = indexed ? readTemporaryChat(taskId, indexed.mainChatId) : manifest;
    const retired = ownedManifest?.retiredChatIds.includes(chatId) || Boolean(indexed && temporaryMainDeleted(taskId, indexed.mainChatId));
    if (type === 'chat-session-transfer' && payload.operation === 'user-reference-cleanup'
      && retired) return action();
    if (indexed || (chatId && manifest && (manifest.chatId === chatId || manifest.retiredChatIds.includes(chatId)))) throw new Error('temporary chat generation is required');
    return action();
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid temporaryChat');
  const generation = (input as Record<string, unknown>).generation;
  if (!Number.isSafeInteger(generation) || Number(generation) < 1 || !/^[A-Za-z0-9_-]{1,128}$/.test(chatId)) throw new Error('invalid temporary chat identity');
  if (!['task-chat-send', 'task-chat-send-codex', 'task-chat-send-traex', 'task-chat-send-pi', 'task-chat-send-dsh', 'chat-resource', 'chat-session-transfer', 'task-chat-title-generate'].includes(type)) throw new Error('unsupported temporary chat action');
  if (type === 'chat-session-transfer' && !String(payload.operation).startsWith('user-reference-')) throw new Error('temporary chat session transfer is not supported');
  if (type === 'task-chat-title-generate' && payload.provider !== manifest?.provider) throw new Error('temporary chat provider mismatch');
  if (type.startsWith('task-chat-send') && manifest?.provider !== (type === 'task-chat-send' ? 'claude-code' : type.slice('task-chat-send-'.length))) throw new Error('temporary chat provider mismatch');
  return scope.run({ taskId, chatId, generation: Number(generation), mainChatId: mainChatId as string | undefined, mainSessionId: mainSessionId as string | null | undefined, systemPrompt }, async () => {
    assertTemporaryChatActive();
    const key = `${taskId}:${chatId}`;
    inflight.set(key, (inflight.get(key) ?? 0) + 1);
    try { return await action(); }
    finally {
      const count = (inflight.get(key) ?? 1) - 1;
      if (count) inflight.set(key, count); else inflight.delete(key);
    }
  });
}
export async function drainTemporaryChatActions(taskId: string, chatId: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (inflight.has(`${taskId}:${chatId}`)) {
    if (Date.now() >= deadline) throw new Error('temporary chat setup is still stopping; retry the same requestId');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Only trusted read-only reference resolution may temporarily leave the consumer scope. */
export function readOrdinaryChatReference<T>(taskId: string, chatId: string, read: () => T): T {
  assertTemporaryChatActive();
  const indexed = indexedTemporaryChat(taskId, chatId);
  const source = readTemporaryChat(taskId);
  if (indexed || (source && (source.chatId === chatId || source.retiredChatIds.includes(chatId)))) throw new Error('temporary chats cannot be referenced');
  return scope.exit(read);
}

function atomicWrite(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { fs.rmSync(temporary, { force: true }); }
}
function temporaryIndexFile(taskId: string, chatId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(chatId)) throw new Error('invalid temporary chatId');
  return path.join(temporaryChatRoot(taskId), 'index', `${chatId}.json`);
}
export function indexedTemporaryChat(taskId: string, chatId: string): { mainChatId?: string } | null {
  try {
    const value = JSON.parse(fs.readFileSync(temporaryIndexFile(taskId, chatId), 'utf8')) as { mainChatId: unknown };
    if (value.mainChatId !== null && (typeof value.mainChatId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.mainChatId))) throw new Error('invalid temporary index');
    return { mainChatId: value.mainChatId === null ? undefined : value.mainChatId as string };
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function parentTombstone(taskId: string, mainChatId: string): string {
  temporaryChatRoot(taskId, mainChatId); // Validate both identifiers.
  return path.join(path.dirname(tasksRoot()), 'user-reference-tombstones', taskId, 'temporary-main', `${mainChatId}.json`);
}
export function temporaryMainDeleted(taskId: string, mainChatId?: string): boolean {
  return mainChatId !== undefined && fs.existsSync(parentTombstone(taskId, mainChatId));
}
export function tombstoneTemporaryMain(taskId: string, mainChatId: string): void {
  atomicWrite(parentTombstone(taskId, mainChatId), { deleted: true });
}
export function listTemporaryChats(taskId: string): TemporaryChatManifest[] {
  const results: TemporaryChatManifest[] = [];
  const legacy = readTemporaryChat(taskId);
  if (legacy) results.push(legacy);
  const directory = path.join(temporaryChatRoot(taskId), 'chats');
  if (fs.existsSync(directory)) for (const mainChatId of fs.readdirSync(directory)) {
    const manifest = readTemporaryChat(taskId, mainChatId);
    if (manifest) results.push(manifest);
  }
  return results;
}
