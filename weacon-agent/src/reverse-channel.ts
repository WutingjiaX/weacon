import fs from 'node:fs';
import path from 'node:path';
import { runAction, type ActionRequest, type ActionResult } from './actions/index.js';
import { weaconHome, getAgentId } from './identity.js';
import { logRequest, logResponse } from './logger.js';
import { sanitizeRevokedTransferInboxEntry, writeTransferInboxEntry } from './actions/session-transfer-fence.js';

interface ReverseAction extends ActionRequest {
  actionId: string;
  deliverySeq: number;
  expiresAt?: string;
}

interface InboxEntry {
  action: ReverseAction;
  state: 'accepted' | 'running' | 'completed';
  receivedAt: string;
  result?: ActionResult;
  responseStatus?: number;
  reported?: boolean;
}

export interface ReverseChannelHandle { stop: () => void }

const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const OFFLINE_RETRY_MS = 60_000;
let flushPromise: Promise<void> | undefined;

function inboxDir(): string {
  const dir = path.join(weaconHome(), 'action-inbox');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function safeActionId(actionId: string): boolean {
  return /^[a-zA-Z0-9_-]{8,80}$/.test(actionId);
}

function entryPath(actionId: string): string {
  if (!safeActionId(actionId)) throw new Error('invalid actionId');
  return path.join(inboxDir(), `${actionId}.json`);
}

function writeEntry(entry: InboxEntry): void {
  writeTransferInboxEntry(entryPath(entry.action.actionId), entry);
}

function readEntry(actionId: string): InboxEntry | null {
  try {
    const stored = JSON.parse(fs.readFileSync(entryPath(actionId), 'utf8')) as InboxEntry;
    const entry = sanitizeRevokedTransferInboxEntry(stored);
    if (entry !== stored) writeEntry(entry);
    return entry;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function cursorPath(): string { return path.join(weaconHome(), 'reverse-channel-cursor'); }
function readCursor(): number {
  try {
    const value = Number(fs.readFileSync(cursorPath(), 'utf8').trim());
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch { return 0; }
}
function writeCursor(value: number): void {
  const target = cursorPath();
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${value}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
}

async function postEvent(weaconUrl: string, auth: string, action: ReverseAction, type: 'accepted' | 'result', result?: ActionResult, status?: number): Promise<boolean> {
  try {
    const response = await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/action-events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: getAgentId(), actionId: action.actionId, deliverySeq: action.deliverySeq, type, status, body: result }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch { return false; }
}

function removeEntry(actionId: string): void {
  try { fs.unlinkSync(entryPath(actionId)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function pruneReverseInbox(now = Date.now()): void {
  for (const name of fs.readdirSync(inboxDir()).filter((item) => item.endsWith('.json'))) {
    const file = path.join(inboxDir(), name);
    try {
      const entry = JSON.parse(fs.readFileSync(file, 'utf8')) as InboxEntry;
      const receivedAt = Date.parse(entry.receivedAt);
      if (entry.reported || (Number.isFinite(receivedAt) && receivedAt < now - INBOX_RETENTION_MS)) fs.unlinkSync(file);
    } catch (error) {
      try {
        if (fs.statSync(file).mtimeMs < now - INBOX_RETENTION_MS) fs.unlinkSync(file);
      } catch {
        // The entry disappeared or cannot be inspected; the next pass retries.
      }
      console.warn(`[weacon-agent] invalid reverse inbox entry ${name}:`, error instanceof Error ? error.message : error);
    }
  }
}

async function runFlushCompleted(weaconUrl: string, auth: string): Promise<void> {
  pruneReverseInbox();
  for (const name of fs.readdirSync(inboxDir()).filter((item) => item.endsWith('.json'))) {
    try {
      const entry = readEntry(name.slice(0, -5));
      if (!entry) continue;
      if (entry.state !== 'completed' || entry.reported || !entry.result) continue;
      if (await postEvent(weaconUrl, auth, entry.action, 'result', entry.result, entry.responseStatus)) {
        removeEntry(entry.action.actionId);
      }
    } catch (error) {
      console.warn(`[weacon-agent] failed to flush reverse action ${name}:`, error instanceof Error ? error.message : error);
    }
  }
}

function flushCompleted(weaconUrl: string, auth: string): Promise<void> {
  if (flushPromise) return flushPromise;
  flushPromise = runFlushCompleted(weaconUrl, auth).finally(() => {
    flushPromise = undefined;
  });
  return flushPromise;
}

function recoverInterruptedActions(): void {
  for (const name of fs.readdirSync(inboxDir()).filter((item) => item.endsWith('.json'))) {
    try {
      const entry = readEntry(name.slice(0, -5));
      if (!entry) continue;
      if (entry.state !== 'running') continue;
      const result: ActionResult = { ok: false, type: entry.action.type, error: 'action interrupted by weacon-agent restart' };
      writeEntry({ ...entry, state: 'completed', result, responseStatus: 500, reported: false });
    } catch (error) {
      console.warn(`[weacon-agent] failed to recover reverse action ${name}:`, error instanceof Error ? error.message : error);
    }
  }
}

async function executeAcceptedAction(weaconUrl: string, auth: string, entry: InboxEntry): Promise<void> {
  const { action } = entry;
  logRequest(action);
  const startedAt = Date.now();
  let result: ActionResult;
  try {
    result = await runAction(action);
  } catch (error) {
    result = { ok: false, type: action.type, error: error instanceof Error ? error.message : String(error) };
  }
  logResponse(action, result, Date.now() - startedAt);
  const responseStatus = result.ok ? 200 : 400;
  const completed: InboxEntry = { ...entry, state: 'completed', result, responseStatus, reported: false };
  writeEntry(completed);
  if (await postEvent(weaconUrl, auth, action, 'result', completed.result, completed.responseStatus)) removeEntry(action.actionId);
}

async function acceptAndRun(weaconUrl: string, auth: string, action: ReverseAction): Promise<void> {
  let entry = readEntry(action.actionId);
  if (!entry) {
    const expired = action.expiresAt && Date.parse(action.expiresAt) <= Date.now();
    entry = expired
      ? { action, state: 'completed', receivedAt: new Date().toISOString(), result: { ok: false, type: action.type, error: 'action expired before delivery' }, responseStatus: 410, reported: false }
      : { action, state: 'accepted', receivedAt: new Date().toISOString() };
    writeEntry(entry);
  }
  if (entry.state === 'completed') {
    if (!entry.reported && entry.result && await postEvent(weaconUrl, auth, action, 'result', entry.result, entry.responseStatus)) {
      removeEntry(entry.action.actionId);
    }
    return;
  }
  if (!(await postEvent(weaconUrl, auth, action, 'accepted'))) return;
  writeCursor(Math.max(readCursor(), action.deliverySeq));
  if (entry.state === 'running') return;
  entry = { ...entry, state: 'running' };
  writeEntry(entry);
  if (entry.state === 'completed') {
    if (await postEvent(weaconUrl, auth, action, 'result', entry.result, entry.responseStatus)) removeEntry(action.actionId);
    return;
  }
  if (action.type === 'chat-search' || action.type === 'plugin-status' || action.type === 'plugin-reconcile') {
    // The accepted/running inbox state and cursor are already durable. Keep
    // reading control actions while search bounds jobs and plugin status shares one CLI probe.
    // Re-delivery observes running/completed state and cannot start it twice.
    void executeAcceptedAction(weaconUrl, auth, entry).catch((error: unknown) => {
      console.warn('[weacon-agent] reverse background query completion failed:', error instanceof Error ? error.message : String(error));
    });
    return;
  }
  await executeAcceptedAction(weaconUrl, auth, entry);
}

async function consumeStream(response: Response, onAction: (action: ReverseAction) => Promise<void>): Promise<void> {
  if (!response.body) throw new Error('reverse channel response has no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = block.split('\n').find((line) => line.startsWith('event:'))?.slice(6).trim();
      const data = block.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim();
      if (event === 'action' && data) await onAction(JSON.parse(data) as ReverseAction);
      boundary = buffer.indexOf('\n\n');
    }
  }
}

export function startReverseChannel(weaconUrl: string, auth: string): ReverseChannelHandle {
  let stopped = false;
  let controller: AbortController | null = null;
  recoverInterruptedActions();
  const run = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        await flushCompleted(weaconUrl, auth);
        const response = await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/channel`, {
          headers: {
            authorization: `Bearer ${auth}`,
            accept: 'text/event-stream',
            'x-weacon-agent-id': getAgentId(),
            'last-event-id': String(readCursor()),
          },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
        console.log('[weacon-agent] local-device reverse channel connected');
        await consumeStream(response, (action) => acceptAndRun(weaconUrl, auth, action));
      } catch (error) {
        if (!stopped) console.warn('[weacon-agent] reverse channel disconnected:', error instanceof Error ? error.message : error);
      }
      if (stopped) break;
      const jittered = Math.round(OFFLINE_RETRY_MS * (0.9 + Math.random() * 0.2));
      await new Promise((resolve) => setTimeout(resolve, jittered));
    }
  };
  void run();
  const flushTimer = setInterval(() => void flushCompleted(weaconUrl, auth), OFFLINE_RETRY_MS);
  flushTimer.unref();
  return { stop: () => { stopped = true; clearInterval(flushTimer); controller?.abort(); } };
}
