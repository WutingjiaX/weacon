import fs from 'node:fs';
import path from 'node:path';
import { completionNotificationsSupported, boundCompletionPayload, type NativeCompletion } from './completion.js';
import { validateRecord, type HookRecord } from './locator.js';
import { atomicJson, localChatsRoot, readJson, readLocator, saveLocator } from './store.js';
import { isLocalPromptRelayProvider } from './providers.js';
import { hasLocalPromptRelay } from './prompt-relay.js';
import { parseLocalChatReceipt } from './receipt.js';

export interface CompletionJob {
  record: HookRecord; locatorId: string; payload: Record<string, unknown>; completionOffset?: number; attempts?: number;
  localPromptRelayReady?: true;
}
let running: Promise<void> | undefined;
const pattern = /^completion-(\d+)-([a-f0-9-]{36})\.json$/i;
export function localCompletionRoot(): string { return path.join(localChatsRoot(), 'completions'); }

function queuedFiles(): string[] {
  try { return fs.readdirSync(localCompletionRoot()); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

export function makeCompletionJob(record: HookRecord, locatorId: string, payload: Record<string, unknown>, value: NativeCompletion, eventId: string): CompletionJob {
  const provider = record.provider;
  const relayReady = isLocalPromptRelayProvider(provider) && hasLocalPromptRelay({ ...record, provider });
  const body = { ...payload, eventId, eventType: 'native-update', runtimeState: 'idle',
    completion: { id: value.id, answer: value.answer } };
  delete (body as Record<string, unknown>).firstQuery;
  boundCompletionPayload(body);
  const { antigravity: _sourceProof, ...identity } = record;
  return { record: { ...identity, eventId, event: 'NativeUpdate' }, locatorId, payload: body, completionOffset: value.offset,
    ...(relayReady ? { localPromptRelayReady: true } : {}) };
}

/** Stage before deleting the acknowledged metadata event; replay never resets retry state. */
export function enqueueCompletion(job: CompletionJob): boolean {
  try {
    const files = queuedFiles();
    if (files.some((name) => pattern.test(name) && name.endsWith(`-${job.record.eventId}.json`))) return true;
    const locator = readLocator(job.locatorId);
    const completion = job.payload.completion as { id: string };
    if (locator.lastNotifiedCompletionId === completion.id) return true;
    if (files.length >= 10_000) return false;
    atomicJson(path.join(localCompletionRoot(), `completion-0-${job.record.eventId}.json`), job);
    return true;
  } catch {
    // An optional notification storage failure must not undo metadata progress.
    // The caller keeps the native cursor unread so it can stage the result later.
    return false;
  }
}

async function drain(): Promise<void> {
  if (!process.env.WEACON_AUTH || !process.env.WEACON_URL) return;
  const files = queuedFiles().map((name) => ({ name, match: name.match(pattern) }))
    .filter((entry) => entry.match && Number(entry.match[1]) <= Date.now())
    .sort((a, b) => Number(a.match![1]) - Number(b.match![1]) || a.name.localeCompare(b.name)).slice(0, 10);
  for (const { name } of files) {
    const file = path.join(localCompletionRoot(), name);
    const job = readJson<CompletionJob>(file);
    if (!job) continue;
    try {
      validateRecord(job.record);
      if (!await completionNotificationsSupported()) { fs.unlinkSync(file); continue; }
      // Recheck offline uninstall/rebinding after the asynchronous capability probe.
      validateRecord(job.record);
      const response = await fetch(`${process.env.WEACON_URL.replace(/\/+$/, '')}/api/agents/local-chats/upsert`, {
        method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${process.env.WEACON_AUTH}`, 'content-type': 'application/json',
          ...(job.localPromptRelayReady ? { 'x-weacon-local-prompt-relay': '1' } : {}) },
        body: JSON.stringify(job.payload), signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if ([400, 404, 409, 410, 413, 422].includes(response.status)) { fs.unlinkSync(file); continue; }
        throw new Error(`Platform local completion failed: HTTP ${response.status}`);
      }
      parseLocalChatReceipt(await response.json());
      const locator = readLocator(job.locatorId);
      if ((job.completionOffset ?? 0) >= (locator.notifiedCompletionOffset ?? 0)) {
        locator.notifiedCompletionOffset = job.completionOffset ?? 0;
        locator.lastNotifiedCompletionId = (job.payload.completion as { id: string }).id;
        saveLocator(locator);
      }
      fs.unlinkSync(file);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/invalid or stale|unregistered or disabled|local session binding is unavailable/.test(message)) { fs.unlinkSync(file); continue; }
      const attempts = (job.attempts ?? 0) + 1;
      const due = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
      const target = path.join(localCompletionRoot(), `completion-${due}-${job.record.eventId}.json`);
      atomicJson(target, { ...job, attempts });
      if (target !== file) fs.unlinkSync(file);
      atomicJson(path.join(localChatsRoot(), 'last-error.json'), { at: new Date().toISOString(), eventId: job.record.eventId, error: message.slice(0, 500) });
    }
  }
}

/** Independent single-flight delivery on the existing wake/timer, never awaited by metadata. */
export function drainLocalCompletions(): Promise<void> {
  if (running) return running;
  running = drain().catch((error) => { console.warn('[local-chats] completion retry deferred:', error instanceof Error ? error.name : 'unknown'); })
    .finally(() => { running = undefined; });
  return running;
}
