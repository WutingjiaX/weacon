import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAgentId } from './identity.js';
import { weaconHome } from './identity.js';
import { getVersion } from './version.js';
import { logStage } from './logger.js';
import { acknowledgeSubagentInjection } from './subagent-injection.js';
import { revokeChatCreationTurn } from './chat-creation-context.js';

/**
 * One stage/event in an action's lifecycle (sent as the platform's `type`
 * column). The four canonical stages are `started | progress | done | failed`;
 * `done`/`failed` are terminal and make the platform derive a bell notification.
 * Actions that conclude but must NOT notify (e.g. high-frequency `task-chat-send`)
 * emit custom terminal stages like `chat-done` / `chat-failed` — still recorded
 * on the execution trace, but not `done`/`failed`, so no notification fires.
 */
export type ActionStage = 'started' | 'progress' | 'done' | 'failed' | (string & {});

export interface CallbackEvent {
  /** Optional caller-minted id used to report CLI delivery status. */
  eventId?: string;
  /** The platform-minted action id this callback belongs to (echoed back). */
  actionId?: string;
  /** The action kind, e.g. 'repo-clone'. */
  actionType: string;
  /** The stage within this action's run. */
  stage: ActionStage;
  /** Stage data (terminal stages typically carry { ok, error?, stdout?, stderr? }). */
  payload?: unknown;
  /** Force a platform bell notification for a non-terminal autonomous event. */
  notify?: boolean;
}

export interface CallbackBody {
  eventId: string;
  createdAt?: string;
  agentId: string;
  version: string;
  actionId?: string;
  actionType: string;
  type: ActionStage;
  payload?: unknown;
  notify?: boolean;
}

interface OutboxEnvelope {
  body: CallbackBody;
  attempts: number;
  nextAttemptAt: number;
  createdAt: string;
  order: number;
}

const queued = new Set<string>();
let flushTimer: ReturnType<typeof setInterval> | undefined;
let currentWeaconUrl = '';
let deliveryChain: Promise<void> = Promise.resolve();
let flushPromise: Promise<void> | undefined;
let nextOrder = Date.now() * 1000;
let callbackTransport: ((body: CallbackBody) => Promise<boolean>) | undefined;
let callbackOutboxName = 'callback-outbox';
const OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const AGENT_NOTIFY_RETENTION_MS = 10 * 60 * 1000;

function envelopeRetentionMs(envelope: OutboxEnvelope): number {
  return envelope.body.actionType === 'agent-notify' ? AGENT_NOTIFY_RETENTION_MS : OUTBOX_RETENTION_MS;
}

function envelopeExpired(envelope: OutboxEnvelope, now = Date.now()): boolean {
  const createdAt = Date.parse(envelope.createdAt);
  return Number.isFinite(createdAt) && createdAt <= now - envelopeRetentionMs(envelope);
}

function outboxDir(): string {
  const dir = path.join(weaconHome(), callbackOutboxName);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function envelopePath(eventId: string): string {
  return path.join(outboxDir(), `${eventId}.json`);
}

function writeEnvelope(envelope: OutboxEnvelope): void {
  const target = envelopePath(envelope.body.eventId);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
}

function retryDelay(attempts: number): number {
  return Math.min(60_000, 1000 * 2 ** Math.min(6, Math.max(0, attempts - 1)));
}

function callbackHeaders(url: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const target = process.env.WEACON_URL?.replace(/\/+$/, '');
  if (process.env.WEACON_AUTH && target && target === url.replace(/\/+$/, '')) {
    headers.authorization = 'Bearer ' + process.env.WEACON_AUTH;
  }
  return headers;
}

async function deliver(weaconUrl: string, envelope: OutboxEnvelope): Promise<boolean> {
  const eventId = envelope.body.eventId;
  const file = envelopePath(eventId);
  if (envelopeExpired(envelope)) {
    try { fs.unlinkSync(file); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    console.warn(`[weacon-agent] expired callback ${eventId} (${envelope.body.actionType}) discarded before delivery`);
    return true;
  }
  envelope.body.createdAt ??= envelope.createdAt;
  try {
    if (callbackTransport) {
      const delivered = await callbackTransport(envelope.body);
      if (!delivered) throw new Error('WS callback was not acknowledged');
      try { fs.unlinkSync(file); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      return true;
    }
    const endpoint = weaconUrl.replace(/\/+$/, '') + '/api/callback';
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: callbackHeaders(weaconUrl), redirect: 'error',
      body: JSON.stringify(envelope.body),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) {
      try { fs.unlinkSync(file); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      return true;
    }
    const responseBody = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 500);
    throw new Error(`HTTP ${response.status}${responseBody ? `: ${responseBody}` : ''}`);
  } catch (err) {
    const attempts = envelope.attempts + 1;
    writeEnvelope({ ...envelope, attempts, nextAttemptAt: Date.now() + retryDelay(attempts) });
    console.warn(`[weacon-agent] callback ${eventId} delivery failed:`, err instanceof Error ? err.message : err);
    return false;
  }
}

/** Select the isolated WS callback transport before starting the outbox. */
export function configureWsCallbackTransport(sender: (body: CallbackBody) => Promise<boolean>): void {
  callbackTransport = sender;
  callbackOutboxName = path.join('ws', 'outbox');
}

function enqueueDelivery(weaconUrl: string, envelope: OutboxEnvelope): Promise<boolean> {
  const eventId = envelope.body.eventId;
  if (queued.has(eventId)) return Promise.resolve(false);
  queued.add(eventId);
  const result = deliveryChain.then(() => deliver(weaconUrl, envelope)).finally(() => queued.delete(eventId));
  deliveryChain = result.then(() => undefined, () => undefined);
  return result;
}

async function runFlushOutbox(weaconUrl: string): Promise<void> {
  let files: string[] = [];
  try {
    files = fs.readdirSync(outboxDir()).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return;
  }
  const envelopes: OutboxEnvelope[] = [];
  for (const name of files) {
    try {
      const envelope = JSON.parse(fs.readFileSync(path.join(outboxDir(), name), 'utf8')) as OutboxEnvelope;
      if (envelopeExpired(envelope)) {
        fs.unlinkSync(path.join(outboxDir(), name));
        continue;
      }
      if (envelope.nextAttemptAt <= Date.now()) envelopes.push(envelope);
    } catch (err) {
      console.warn(`[weacon-agent] invalid callback outbox entry ${name}:`, err instanceof Error ? err.message : err);
    }
  }
  envelopes.sort((left, right) => (left.order ?? Date.parse(left.createdAt)) - (right.order ?? Date.parse(right.createdAt)));
  for (const envelope of envelopes) await enqueueDelivery(weaconUrl, envelope);
}

function flushOutbox(weaconUrl: string): Promise<void> {
  if (flushPromise) return flushPromise;
  flushPromise = runFlushOutbox(weaconUrl).finally(() => {
    flushPromise = undefined;
  });
  return flushPromise;
}

/** Resume durable callback delivery after an agent restart. */
export function startCallbackOutbox(weaconUrl: string): void {
  currentWeaconUrl = weaconUrl;
  if (flushTimer) clearInterval(flushTimer);
  void flushOutbox(currentWeaconUrl);
  flushTimer = setInterval(() => void flushOutbox(currentWeaconUrl), 3000);
  flushTimer.unref();
}

/**
 * POST a single action-trace callback to the Weacon platform. The platform
 * mints an `actionId` when it dispatches an action; the agent echoes it on
 * every callback so the platform can aggregate a run's stages
 * (started → progress → done/failed) into one execution timeline
 * (Weacon exposes POST /api/callback to receive these).
 *
 * Every callback carries the agent's current `version` so the platform can keep
 * the displayed version fresh on each callback (not just on the startup
 * report) — useful right after a self-update.
 */
export async function sendCallback(weaconUrl: string, event: CallbackEvent): Promise<boolean> {
  const chatId = (event.payload as { chatId?: unknown } | undefined)?.chatId;
  if (event.actionId && typeof chatId === 'string' && ['chat-done', 'chat-failed'].includes(event.stage)) {
    revokeChatCreationTurn(chatId, event.actionId);
  }
  // Mirror every stage into the local daily action log first — this is the
  // action's "intermediate log". Best-effort and independent of the network.
  logStage(event.actionId, event.actionType, event.stage, event.payload);
  const createdAt = new Date().toISOString();
  const body: CallbackBody = {
    eventId: event.eventId ?? crypto.randomUUID(),
    createdAt,
    agentId: getAgentId(),
    version: getVersion(),
    actionId: event.actionId,
    actionType: event.actionType,
    type: event.stage,
    payload: event.payload,
    notify: event.notify,
  };
  const envelope: OutboxEnvelope = { body, attempts: 0, nextAttemptAt: Date.now(), createdAt, order: nextOrder++ };
  try {
    writeEnvelope(envelope);
    try { acknowledgeSubagentInjection(event); } catch (error) {
      console.warn('[weacon-agent] subchat acceptance checkpoint failed:', String(error));
    }
    return enqueueDelivery(weaconUrl, envelope);
  } catch (err) {
    console.warn('[weacon-agent] callback outbox write failed:', err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Send disposable live UI data without touching the durable callback outbox or
 * action log. Delivery is best-effort and callers must not use it for state.
 */
export async function sendEphemeralCallback(
  weaconUrl: string,
  event: CallbackEvent,
  timeoutMs = 2_000,
): Promise<boolean> {
  const body: CallbackBody = {
    eventId: crypto.randomUUID(),
    agentId: getAgentId(),
    version: getVersion(),
    actionId: event.actionId,
    actionType: event.actionType,
    type: event.stage,
    payload: event.payload,
    notify: event.notify,
  };
  try {
    if (callbackTransport) return callbackTransport(body);
    const endpoint = weaconUrl.replace(/\/+$/, '') + '/api/callback';
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: callbackHeaders(weaconUrl), redirect: 'error',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}
