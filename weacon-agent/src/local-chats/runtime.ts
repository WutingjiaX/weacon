import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAgentId } from '../identity.js';
import { allLocalLocators, atomicJson, fingerprint, homeRegistrations, initializeNotificationTracking, localChatsRoot, privateDirectory, readJson, readLocator, saveLocator, type LocalLocator } from './store.js';
import { nativeFirstQuery, nativeRuntimeState, registerLocator, validateNativeFile, validateRecord, type HookRecord } from './locator.js';
import { scanNativeCompletion } from './completion.js';
import { drainLocalCompletions, enqueueCompletion, makeCompletionJob, type CompletionJob } from './completion-queue.js';
import { hasNativeUserQuery } from './admission.js';
import { drainLocalAgentRuns } from './agent-run.js';
import { gitBranch, reportableBranch } from './git-branch.js';
import { observeAntigravity } from './native-antigravity.js';
import { parseLocalChatReceipt } from './receipt.js';

export { gitBranch } from './git-branch.js';
const events = { SessionStart: 'session-start', UserPromptSubmit: 'prompt', Stop: 'stop', SessionEnd: 'session-end',
  NativeUpdate: 'native-update', PreInvocation: 'native-update', PostInvocation: 'native-update' } as const;
interface Prepared {
  record: HookRecord; locatorId: string; payload: Record<string, unknown>; completionOffset?: number;
  notification?: CompletionJob; completionCursor?: LocalLocator['completionCursor'];
}
let running: Promise<void> | undefined;
let timer: NodeJS.Timeout | undefined;
let retryAt = 0;
let failures = 0;
let tailCursor = 0;
let rejectedBinding: string | undefined;
class RegistrationHttpError extends Error {
  constructor(readonly status: number) { super(`Platform local chat registration failed: HTTP ${status}`); }
}

function rememberObservation(locator: LocalLocator, eventId: string): void {
  locator.recentNativeEventIds = [...(locator.recentNativeEventIds ?? []).slice(-15), eventId];
}

/** Observe only Hook-discovered files, including sessions awaiting their first query. */
function enqueueNativeUpdates(): void {
  const homes = homeRegistrations();
  const locators = allLocalLocators().filter((row) => (row.chatId || row.awaitingUserQuery) && row.bindingFingerprint === fingerprint()
    && homes.some((home) => home.providerHomeKey === row.providerHomeKey && home.bindingFingerprint === row.bindingFingerprint));
  if (!locators.length) return;
  const queue = privateDirectory(path.join(localChatsRoot(), 'queue'));
  if (fs.readdirSync(queue).length >= 10_000) return;
  for (let count = 0; count < Math.min(200, locators.length); count += 1) {
    const locator = locators[(tailCursor + count) % locators.length];
    try {
      const file = validateNativeFile(locator);
      const stat = fs.statSync(file);
      const newlyAttached = locator.provider === 'antigravity' && locator.chatId && locator.awaitingUserQuery;
      if (!newlyAttached && locator.nativeSize === stat.size && locator.nativeMtime === stat.mtimeMs && !locator.completionCursor?.more) continue;
      const eventId = randomUUID();
      const record: HookRecord = { eventId, provider: locator.provider, providerHome: locator.providerHome,
        providerHomeKey: locator.providerHomeKey, bindingFingerprint: locator.bindingFingerprint, sessionId: locator.sessionId,
        cwd: locator.latestCwd ?? locator.cwd, event: 'NativeUpdate', observedAt: new Date().toISOString(), transcriptPath: file };
      atomicJson(path.join(queue, `${Date.now()}-${eventId}.json`), record);
      locator.nativeSize = stat.size; locator.nativeMtime = stat.mtimeMs; saveLocator(locator);
    } catch { /* Missing/replaced files remain unavailable; never widen locator scope. */ }
  }
  tailCursor = (tailCursor + 200) % locators.length;
}

export function localChatsDiagnostics(): Record<string, unknown> {
  let pending = 0;
  try { pending = fs.readdirSync(path.join(localChatsRoot(), 'queue')).filter((file) => file.endsWith('.json')).length; } catch { /* empty */ }
  return { pending, failures, bindingRejected: rejectedBinding === fingerprint(), retryAt: retryAt ? new Date(retryAt).toISOString() : null,
    lastError: readJson(path.join(localChatsRoot(), 'last-error.json')), hookError: readJson(path.join(localChatsRoot(), 'hook-error.json')) };
}
async function flush(): Promise<void> {
  initializeNotificationTracking();
  if (Date.now() < retryAt || rejectedBinding === fingerprint() || !process.env.WEACON_AUTH || !process.env.WEACON_URL) return;
  if (!homeRegistrations().length && !fs.existsSync(path.join(localChatsRoot(), 'queue'))) return;
  enqueueNativeUpdates();
  const queue = privateDirectory(path.join(localChatsRoot(), 'queue'));
  const files = fs.readdirSync(queue).filter((file) => /^\d+-[a-f0-9-]{36}\.json$/.test(file)).sort();
  const deferredAntigravity = new Set<string>();
  let remaining = 50;
  for (const filename of files) {
    if (!remaining) break;
    const file = path.join(queue, filename);
    const value = readJson<HookRecord | Prepared>(file);
    if (!value) continue;
    const record = 'record' in value ? value.record : value;
    const antigravitySession = record.provider === 'antigravity'
      ? JSON.stringify([record.bindingFingerprint, record.providerHomeKey, record.sessionId]) : undefined;
    if (antigravitySession && deferredAntigravity.has(antigravitySession)) continue;
    remaining--;
    let sending = false;
    try {
      validateRecord(record);
      const observed = 'payload' in value ? readLocator(value.locatorId) : registerLocator(record);
      if (record.desktopLaunchRef && !('payload' in value)) {
        const desktopRequestId = (await import('../desktop/terminal.js')).claimDesktopObservation(record, observed);
        if (desktopRequestId && observed.desktopRequestId !== desktopRequestId) {
          observed.desktopRequestId = desktopRequestId;
          saveLocator(observed);
        }
      }
      if (observed.recentNativeEventIds?.includes(record.eventId)) {
        fs.unlinkSync(file);
        continue;
      }
      if (!('payload' in value) && observed.provider === 'antigravity') {
        const previousActivity = observed.antigravityActivity;
        observeAntigravity(observed, record);
        if (observed.antigravityActivity !== previousActivity) saveLocator(observed);
      }
      if (!observed.initialBranch) {
        observed.initialBranch = observed.cwd === path.normalize(record.cwd) ? await gitBranch(observed.cwd)
          : { branchKind: 'unknown', branchName: 'default' };
        saveLocator(observed);
      }
      const initialBranch = observed.initialBranch;
      // Keep only the private locator until genuine user input is persisted. Tail
      // observation recovers late writes even if UserPromptSubmit ran before them.
      // Apply this to pre-upgrade prepared retries too, without rewriting event IDs.
      if (!observed.chatId && (observed.provider === 'antigravity' || !await hasNativeUserQuery(observed))) {
        observed.awaitingUserQuery = true;
        rememberObservation(observed, record.eventId);
        saveLocator(observed);
        fs.unlinkSync(file);
        continue;
      }
      if (observed.awaitingUserQuery) {
        delete observed.awaitingUserQuery;
        saveLocator(observed);
      }
      let prepared: Prepared;
      if ('payload' in value) {
        prepared = value;
        if (prepared.payload.completion) {
          // Upgrade an in-flight pre-fix event without changing the payload already
          // accepted under its event ID. Its exact original body becomes the retry job.
          const eventId = randomUUID();
          const { completion: _completion, ...payload } = prepared.payload;
          prepared = { record: { ...prepared.record, eventId }, locatorId: prepared.locatorId,
            payload: { ...payload, eventId },
            notification: { record: prepared.record, locatorId: prepared.locatorId,
              payload: prepared.payload, completionOffset: prepared.completionOffset },
            completionCursor: prepared.completionCursor ?? { offset: prepared.completionOffset ?? 0, answer: '', turnId: '', more: true, completed: true } };
          atomicJson(file, prepared);
        }
      }
      else {
        const locator = observed;
        const branch = locator.chatId ? await gitBranch(record.cwd) : initialBranch;
        const firstQuery = nativeFirstQuery(locator);
        const scan = await scanNativeCompletion(locator, record);
        if (record.event === 'Stop') locator.lastNativeStopAt = record.observedAt;
        // Completion delivery can acknowledge while this asynchronous scan is running.
        const latest = readLocator(locator.locatorId);
        locator.notifiedCompletionOffset = latest.notifiedCompletionOffset;
        locator.lastNotifiedCompletionId = latest.lastNotifiedCompletionId;
        const nativeState = nativeRuntimeState(locator, record.event);
        const completedAtCurrentEnd = scan?.cursor.completed && !scan.cursor.more
          && scan.cursor.offset === fs.statSync(validateNativeFile(locator)).size;
        locator.sequence = Math.max(locator.sequence, latest.sequence) + 1;
        saveLocator(locator);
        prepared = { record, locatorId: locator.locatorId, completionCursor: scan?.cursor, payload: {
          protocolVersion: 1, eventId: record.eventId, agentId: getAgentId(), provider: record.provider,
          sessionId: record.sessionId, providerHomeKey: record.providerHomeKey, locatorId: locator.locatorId,
          cwd: locator.chatId ? path.normalize(record.cwd) : locator.cwd,
          branchKind: branch.branchKind, branchName: reportableBranch(branch.branchName), ...(branch.branchKey ? { branchKey: branch.branchKey } : {}),
          eventType: events[record.event as keyof typeof events],
          ...(firstQuery ? { firstQuery } : {}),
          ...(locator.desktopRequestId ? { desktopRequestId: locator.desktopRequestId } : {}), observedAt: record.observedAt, sequence: locator.sequence,
          runtimeState: completedAtCurrentEnd && locator.provider !== 'antigravity' ? 'idle' : nativeState,
        } };
        if (scan?.completion) prepared.notification = makeCompletionJob(record, locator.locatorId, prepared.payload, scan.completion, randomUUID());
        atomicJson(file, prepared);
      }
      // Prepared payloads survive restarts, but revocation must take effect before every network attempt.
      validateRecord(record);
      sending = true;
      const response = await fetch(`${process.env.WEACON_URL.replace(/\/+$/, '')}/api/agents/local-chats/upsert`, {
        method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${process.env.WEACON_AUTH}`, 'content-type': 'application/json' },
        body: JSON.stringify(prepared.payload), signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) { void response.body?.cancel().catch(() => undefined); throw new RegistrationHttpError(response.status); }
      const result = parseLocalChatReceipt(await response.json());
      const locator = readLocator(prepared.locatorId);
      Object.assign(locator, { folderId: result.folderId ?? undefined, taskId: result.taskId, chatId: result.chatId });
      // Stage completion durably before advancing its read cursor or deleting the
      // metadata event. Bot delivery is entirely independent of this acknowledgement.
      const staged = !prepared.notification || enqueueCompletion(prepared.notification);
      if (staged && prepared.completionCursor && prepared.completionCursor.offset >= (locator.completionCursor?.offset ?? 0)) locator.completionCursor = prepared.completionCursor;
      if (!staged) locator.completionCursor = { offset: locator.notifiedCompletionOffset ?? 0, answer: '', turnId: '', ...locator.completionCursor, more: true };
      rememberObservation(locator, record.eventId);
      saveLocator(locator);
      fs.unlinkSync(file);
      failures = 0; retryAt = 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      atomicJson(path.join(localChatsRoot(), 'last-error.json'), { at: new Date().toISOString(), eventId: record.eventId, error: message.slice(0, 500) });
      if (error instanceof RegistrationHttpError && [401, 403].includes(error.status)) {
        rejectedBinding = fingerprint(); // Preserve queue but freeze this revoked binding until reconnect.
        break;
      }
      if ((error instanceof RegistrationHttpError && [400, 404, 409, 410, 413, 422].includes(error.status))
        || record.bindingFingerprint !== fingerprint() || /invalid or stale|subagent session|unregistered|identity (?:changed|mismatch)|unsafe native/.test(message)) {
        // Rejected records have no prompt text; do not replay them under another owner.
        const rejected = privateDirectory(path.join(localChatsRoot(), 'rejected'));
        atomicJson(path.join(rejected, filename), { eventId: record.eventId, provider: record.provider, sessionId: record.sessionId, observedAt: record.observedAt, error: message });
        fs.unlinkSync(file);
        continue;
      }
      if (!sending) {
        // Native files can lag SessionStart; other sessions must still progress.
        const expired = Date.now() - Date.parse(record.observedAt) > 24 * 60 * 60_000;
        if (!expired && antigravitySession && /native session not written yet|native session identity not confirmed/.test(message)) {
          // Preserve the native hook order until its transcript can authenticate
          // the session. In particular, don't let idle overtake a delayed Stop.
          deferredAntigravity.add(antigravitySession);
          remaining++;
          continue;
        }
        const target = expired
          ? path.join(privateDirectory(path.join(localChatsRoot(), 'rejected')), filename)
          : path.join(queue, `${Date.now()}-${record.eventId}.json`);
        if (file !== target) fs.renameSync(file, target);
        continue;
      }
      failures += 1;
      retryAt = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
      break;
    }
  }
}
export function wakeLocalChats(): Promise<void> {
  void drainLocalCompletions();
  void drainLocalAgentRuns();
  if (running) return running;
  running = flush().catch((error) => { console.warn('[local-chats] queue unavailable:', error instanceof Error ? error.message : String(error)); })
    .finally(() => {
      running = undefined;
      void drainLocalCompletions();
      void drainLocalAgentRuns();
      void import('../desktop/terminal.js').then(module => module.settleDesktopTerminals());
    });
  return running;
}
export function startLocalChats(): () => void {
  if (timer) return () => {};
  wakeLocalChats();
  timer = setInterval(wakeLocalChats, 3000); timer.unref();
  return () => { if (timer) clearInterval(timer); timer = undefined; };
}
