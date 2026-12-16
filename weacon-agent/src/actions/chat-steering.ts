import { logMsg } from '../logger.js';
import { steeringRecovery, recoverNativeSteering, type SteeringRecovery } from './steering-recovery.js';
import { resolveChatResources } from './chat-resources.js';
import type { NativeSessionHistory } from './session-history.js';
import { AppServerResponseError } from '../app-server-response-error.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { tasksRoot } from '../identity.js';
import type { ActionResult } from './index.js';

type AcceptedReporter = (delivery: Delivery) => void | Promise<unknown>;
export type Delivery = { status: 'accepted' | 'pending' | 'rejected' | 'unknown'; messageId: string; runId: string; nativeTurnId?: string; nativeMessageId?: string; reason?: string };
interface StoredReceipt { hash: string; delivery: Delivery; resources?: unknown; recovery?: SteeringRecovery }

/** Never log prompt text, raw receipt contents, resource data, or filesystem paths. */
export function logSteeringFailure(operation: string, payload: Record<string, unknown>, error: unknown): void {
  try {
    const code = error instanceof SyntaxError ? 'INVALID_JSON' : typeof (error as NodeJS.ErrnoException)?.code === 'string' ? (error as NodeJS.ErrnoException).code : 'RECEIPT_ERROR';
    logMsg(undefined, 'chat-steering', 'Steering receipt operation failed; delivery remains unconfirmed', {
      operation, taskId: payload.taskId, chatId: payload.chatId, messageId: payload.messageId, code,
    }, 'warn');
  } catch { /* Logging can fail on the same full disk; never escape a stream callback. */ }
}

function readReceipt(file: string, messageId: string): StoredReceipt {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stored = value as Partial<StoredReceipt> | null;
  if (!stored || typeof stored.hash !== 'string' || !stored.delivery || stored.delivery.messageId !== messageId
    || typeof stored.delivery.runId !== 'string' || !['pending', 'unknown', 'accepted', 'rejected'].includes(stored.delivery.status)) {
    throw new Error('INVALID_RECEIPT');
  }
  return stored as StoredReceipt;
}
const generation = randomUUID();
const inflight = new Set<string>();
export function steeringRunId(nativeId: string | null | undefined): string | null { return nativeId ? `${generation}:${nativeId}` : null; }
export function steeringState(runId: string | null, pending: unknown, resourceKinds: string[] = ['image', 'file'], supported = true) {
  const canSteer = Boolean(supported && runId && !pending);
  const reason = !supported ? 'UNSUPPORTED' : !runId ? 'NO_ACTIVE_TURN' : pending ? 'AWAITING_USER' : undefined;
  return { runId, canSteer, reason, steering: { supported, canSteer, runId, reason, resourceKinds } };
}
export class SteeringRejected extends Error {}
export function checkSteeringTarget(expected: unknown, actual: string | null, pending: unknown): void {
  if (!actual) throw new SteeringRejected('NO_ACTIVE_TURN');
  if (expected !== actual) throw new SteeringRejected('RUN_CHANGED');
  if (pending) throw new SteeringRejected('AWAITING_USER');
}
function receiptPath(payload: Record<string, unknown>): string {
  const taskId = String(payload.taskId ?? '');
  const chatId = String(payload.chatId ?? '');
  const messageId = String(payload.messageId ?? payload.clientUserMessageId ?? '');
  if (![taskId, chatId, messageId].every((id) => /^[a-zA-Z0-9_-]{1,160}$/.test(id))) throw new SteeringRejected('INVALID_MESSAGE_ID');
  return path.join(tasksRoot(), taskId, 'message-deliveries', chatId, `${messageId}.json`);
}
function writeReceipt(file: string, receipt: object, reserve = false): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(receipt)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (reserve) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    return true;
  } catch (error) {
    if (reserve && (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* A failed cleanup must not hide the original persistence error. */ }
  }
}
function response(type: string, delivery: Delivery): ActionResult {
  return { ok: delivery.status === 'accepted', type, result: { delivery, steered: delivery.status === 'accepted' }, ...(delivery.reason ? { error: delivery.reason } : {}) };
}
export async function steerStatus(type: string, payload: Record<string, unknown>): Promise<ActionResult> {
  const messageId = String(payload.messageId ?? payload.clientUserMessageId ?? '');
  let fallback: Delivery = { status: 'unknown', messageId, runId: '', reason: 'RECEIPT_UNAVAILABLE' };
  try {
    const file = receiptPath(payload);
    if (!fs.existsSync(file)) return response(type, { ...fallback, reason: 'NOT_FOUND' });
    const stored = readReceipt(file, messageId);
    if (['accepted', 'rejected'].includes(stored.delivery.status) || inflight.has(file)) return response(type, stored.delivery);
    fallback = { ...stored.delivery, status: 'unknown', reason: stored.delivery.status === 'pending' ? 'AGENT_RESTARTED' : stored.delivery.reason };
    // Recovery identity is reserved before provider I/O. Old receipts and request-
    // supplied session IDs cannot authorize a lookup in a different native session.
    const recovery = stored.recovery;
    if (!recovery || steeringRecovery(type, recovery.sessionId)?.provider !== recovery.provider) return response(type, fallback);
    const nativeMessageId = await recoverNativeSteering(String(payload.taskId), String(payload.chatId), messageId, recovery);
    if (!nativeMessageId) return response(type, fallback);
    // Re-read after asynchronous history I/O: a live replay may have settled it.
    const latest = readReceipt(file, messageId);
    if (latest.hash !== stored.hash || JSON.stringify(latest.recovery) !== JSON.stringify(recovery)) return response(type, fallback);
    if (['accepted', 'rejected'].includes(latest.delivery.status)) return response(type, latest.delivery);
    const delivery: Delivery = { ...latest.delivery, status: 'accepted', nativeMessageId };
    delete delivery.reason;
    writeReceipt(file, { ...latest, delivery });
    return response(type, delivery);
  } catch (error) {
    logSteeringFailure('status-recovery', payload, error);
    return response(type, fallback);
  }
}
export function rejectSteering(type: string, payload: Record<string, unknown>, error: unknown): Promise<ActionResult> {
  return deliverSteering(type, payload, async () => { throw new SteeringRejected(error instanceof Error ? error.message : String(error)); });
}
/** A late native replay can resolve a previously ambiguous pipe write. */
export function acceptLateSteering(payload: Record<string, unknown>, accepted: AcceptedReporter): void {
  let delivery: Delivery;
  try {
    const file = receiptPath(payload);
    const receipt = readReceipt(file, String(payload.messageId ?? ''));
    if (receipt.delivery.runId !== payload.expectedRunId || !['pending', 'unknown'].includes(receipt.delivery.status)) return;
    delivery = { ...receipt.delivery, status: 'accepted', nativeMessageId: receipt.delivery.messageId };
    delete delivery.reason;
    writeReceipt(file, { ...receipt, delivery });
  } catch (error) {
    logSteeringFailure('late-ack', payload, error);
    return; // Keep the original receipt; steer-status can recover from native UUID later.
  }
  try { void Promise.resolve(accepted(delivery)).catch((error) => logSteeringFailure('late-ack-notify', payload, error)); }
  catch (error) { logSteeringFailure('late-ack-notify', payload, error); }
}
/** Reserve durably before provider I/O. A crashed reservation is never sent again. */
export async function deliverSteering(type: string, payload: Record<string, unknown>, send: () => Promise<{ nativeTurnId?: string; nativeMessageId?: string }>, accepted?: AcceptedReporter): Promise<ActionResult> {
  const delivery: Delivery = { status: 'pending', messageId: String(payload.messageId ?? payload.clientUserMessageId ?? ''), runId: String(payload.expectedRunId ?? '') };
  let file: string;
  try { file = receiptPath(payload); } catch (error) { return response(type, { ...delivery, status: 'rejected', reason: String(error) }); }
  const hash = createHash('sha256').update(JSON.stringify([type, payload.sessionId, delivery.runId, payload.text, payload.resources, payload.mentions])).digest('hex');
  if (fs.existsSync(file)) {
    let stored: StoredReceipt;
    try { stored = readReceipt(file, delivery.messageId); } catch (error) { logSteeringFailure('duplicate', payload, error); return response(type, { ...delivery, status: 'unknown', reason: 'RECEIPT_UNAVAILABLE' }); }
    if (stored.hash !== hash) return response(type, { ...delivery, status: 'rejected', reason: 'MESSAGE_ID_CONFLICT' });
    return steerStatus(type, payload);
  }
  if (!delivery.runId) return response(type, { ...delivery, status: 'rejected', reason: 'EXPECTED_RUN_ID_REQUIRED' });
  const recovery = steeringRecovery(type, payload.sessionId);
  if (!writeReceipt(file, { hash, delivery, resources: payload.resources, recovery }, true)) return deliverSteering(type, payload, send, accepted);
  inflight.add(file);
  const completion = (async () => {
    try {
      const native = await send();
      Object.assign(delivery, native, { status: 'accepted' });
    } catch (error) {
      delivery.status = error instanceof SteeringRejected || error instanceof AppServerResponseError ? 'rejected' : 'unknown';
      delivery.reason = error instanceof Error ? error.message : String(error);
    }
    try { writeReceipt(file, { hash, delivery, resources: payload.resources, recovery }); }
    catch (error) {
      logSteeringFailure('settle', payload, error);
      return response(type, { ...delivery, status: 'unknown', reason: 'RECEIPT_UNAVAILABLE' });
    } finally { inflight.delete(file); }
    if (delivery.status === 'accepted' && accepted) {
      try { void Promise.resolve(accepted(delivery)).catch((error) => logSteeringFailure('accepted-notify', payload, error)); }
      catch (error) { logSteeringFailure('accepted-notify', payload, error); }
    }
    return response(type, delivery);
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([completion, new Promise<ActionResult>((resolve) => {
      timer = setTimeout(() => resolve(response(type, { ...delivery })), 1_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** UUID-based resource restoration; never match user messages by text or position. */
export function restoreSteeringHistoryResources(taskId: string, chatId: string, history: NativeSessionHistory): NativeSessionHistory {
  for (const event of history.events) {
    const raw = event.payload.event && typeof event.payload.event === 'object' ? event.payload.event as Record<string, unknown> : undefined;
    const messageId = event.payload.messageId ?? event.payload.nativeMessageId ?? (raw?.type === 'user' ? raw.uuid : undefined);
    if (typeof messageId !== 'string') continue;
    try {
      const file = receiptPath({ taskId, chatId, messageId });
      if (!fs.existsSync(file)) continue;
      const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { resources?: unknown };
      const resources = resolveChatResources(chatId, stored.resources).map((resource) => resource.descriptor);
      if (raw) {
        raw.weaconResources = resources;
        const message = raw.message as Record<string, unknown> | undefined;
        if (Array.isArray(message?.content)) message.content = message.content.filter((part) => !part || typeof part !== 'object' || part.type !== 'image');
      } else event.payload.resources = resources;
    } catch { /* Missing/deleted resources must not prevent history loading. */ }
  }
  return history;
}
