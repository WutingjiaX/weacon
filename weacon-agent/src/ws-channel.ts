import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { runAction, type ActionResult } from './actions/index.js';
import type { CallbackBody } from './callback.js';
import { weaconHome, getAgentId, getLocalIp } from './identity.js';
import { logRequest, logResponse } from './logger.js';
import { getVersion } from './version.js';
import { writeConnectionStatus } from './connection-status.js';
import { createWsWire } from './ws-wire.js';
import { createWsTerminalBridge } from './ws-terminal.js';
import { AGENT_INSTANCE_ID } from './runtime-instance.js';
import { sanitizeRevokedTransferInboxEntry, writeTransferInboxEntry } from './actions/session-transfer-fence.js';

interface WsAction {
  actionId: string;
  deliverySeq: number;
  actionType: string;
  request?: unknown;
  expiresAt?: string;
}

interface InboxEntry {
  action: WsAction;
  state: 'accepted' | 'running' | 'completed';
  result?: ActionResult;
  status?: number;
  acknowledged?: boolean;
  receivedAt?: string;
}

export interface WsChannelHandle {
  stop: () => void;
  sendCallback: (body: CallbackBody) => Promise<boolean>;
}

const INSTANCE_STARTED_AT = new Date().toISOString();
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

function wsRoot(): string {
  const dir = path.join(weaconHome(), 'ws');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function inboxDir(): string {
  const dir = path.join(wsRoot(), 'inbox');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function entryPath(actionId: string): string {
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(actionId)) throw new Error('invalid actionId');
  return path.join(inboxDir(), `${actionId}.json`);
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

function writeEntry(entry: InboxEntry): void {
  writeTransferInboxEntry(entryPath(entry.action.actionId), entry);
}

function endpoint(weaconUrl: string): string {
  const url = new URL(weaconUrl.replace(/\/+$/, '') + '/agent-channel-ws');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export function startWsChannel(weaconUrl: string, auth: string, options: {
  port?: number; ip?: string; reportPort?: number; activeChatIds?: () => string[];
} = {}): WsChannelHandle {
  let stopped = false;
  let socket: WebSocket | undefined;
  let wire: ReturnType<typeof createWsWire> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  let connectionId = '';
  let reportTimer: ReturnType<typeof setInterval> | undefined;
  let reportSequence = 0;
  let reportAcknowledged = 0;
  let lastReceivedAt = Date.now();
  const executing = new Set<string>();
  const recovered: WsAction[] = [];
  const callbackWaiters = new Map<string, (ok: boolean) => void>();

  for (const name of fs.readdirSync(inboxDir()).filter((value) => value.endsWith('.json'))) {
    try {
      const entry = readEntry(name.slice(0, -5));
      if (!entry) continue;
      if (entry.acknowledged && entry.receivedAt && Date.parse(entry.receivedAt) < Date.now() - 7 * 86400_000) {
        fs.unlinkSync(entryPath(entry.action.actionId)); continue;
      }
      if (entry.state === 'accepted') recovered.push(entry.action);
      if (entry.state !== 'running') continue;
      const result: ActionResult = { ok: false, type: entry.action.actionType, error: 'action interrupted by weacon-agent restart' };
      writeEntry({ ...entry, state: 'completed', result, status: 500 });
    } catch (error) {
      console.warn(`[weacon-agent] failed to recover WS inbox entry ${name}:`, error instanceof Error ? error.message : error);
    }
  }

  const send = (type: string, payload: unknown): boolean => {
    if (!socket || socket.readyState !== WebSocket.OPEN || !connectionId) return false;
    if (socket.bufferedAmount >= MAX_BUFFERED_BYTES) {
      socket.close(1013, 'agent channel backpressure limit reached');
      return false;
    }
    try { wire?.send({ version: 1, type, connectionId, payload }); return true; }
    catch { socket.close(); return false; }
  };

  const terminals = options.port ? createWsTerminalBridge(options.port, send) : undefined;
  const launch = (action: WsAction) => {
    if (executing.has(action.actionId)) return;
    executing.add(action.actionId);
    // Action-specific resource limits remain authoritative, as in direct HTTP.
    // A slow query must never prevent Stop or an interactive answer from running.
    void execute(action).catch((error: unknown) => {
      console.warn('[weacon-agent] WS action failed:', error instanceof Error ? error.message : error);
      socket?.close(1011, 'action delivery failed');
    }).finally(() => executing.delete(action.actionId));
  };

  const execute = async (action: WsAction) => {
    let entry = readEntry(action.actionId);
    if (entry?.state === 'completed' && entry.result) {
      send('action.result', { actionId: action.actionId, deliverySeq: action.deliverySeq, status: entry.status, body: entry.result });
      return;
    }
    if (entry?.state === 'running') {
      send('action.accepted', { actionId: action.actionId, deliverySeq: action.deliverySeq });
      send('action.running', { actionId: action.actionId, deliverySeq: action.deliverySeq });
      return;
    }
    if (!entry) {
      if (action.expiresAt && Date.parse(action.expiresAt) <= Date.now()) {
        const result: ActionResult = { ok: false, type: action.actionType, error: 'action expired before delivery' };
        writeEntry({ action, state: 'completed', result, status: 410 });
        send('action.result', { actionId: action.actionId, deliverySeq: action.deliverySeq, status: 410, body: result });
        return;
      }
      entry = { action, state: 'accepted', receivedAt: new Date().toISOString() };
      writeEntry(entry);
    }
    if (entry.state === 'completed' && entry.result) {
      send('action.result', { actionId: action.actionId, deliverySeq: action.deliverySeq, status: entry.status, body: entry.result });
      return;
    }
    send('action.accepted', { actionId: action.actionId, deliverySeq: action.deliverySeq });
    entry = { ...entry, state: 'running' };
    writeEntry(entry);
    send('action.running', { actionId: action.actionId, deliverySeq: action.deliverySeq });
    const request = { type: action.actionType, payload: action.request, actionId: action.actionId };
    logRequest(request);
    const startedAt = Date.now();
    let result: ActionResult;
    try { result = await runAction(request); }
    catch (error) { result = { ok: false, type: action.actionType, error: error instanceof Error ? error.message : String(error) }; }
    logResponse(request, result, Date.now() - startedAt);
    const status = result.ok ? 200 : 400;
    const completed = { ...entry, state: 'completed' as const, result, status };
    writeEntry(completed);
    send('action.result', { actionId: action.actionId, deliverySeq: action.deliverySeq, status: completed.status, body: completed.result });
  };

  const resendCompleted = () => {
    for (const name of fs.readdirSync(inboxDir()).filter((value) => value.endsWith('.json'))) {
      try {
        const entry = readEntry(name.slice(0, -5));
        if (!entry) continue;
        if (entry.state === 'completed' && entry.result && !entry.acknowledged) send('action.result', {
          actionId: entry.action.actionId,
          deliverySeq: entry.action.deliverySeq,
          status: entry.status,
          body: entry.result,
        });
      } catch (error) {
        console.warn('[weacon-agent] invalid WS inbox entry:', error instanceof Error ? error.message : error);
      }
    }
  };

  const connect = () => {
    if (stopped) return;
    writeConnectionStatus('connecting', 'connecting reverse-ws transport', 'reverse-ws');
    const candidate = new WebSocket(endpoint(weaconUrl), ['weacon-agent-channel-v1'], {
      handshakeTimeout: 10_000,
      maxPayload: 16 * 1024 * 1024,
      headers: {
        authorization: `Bearer ${auth}`,
        'x-weacon-agent-id': getAgentId(),
        'x-weacon-instance-id': AGENT_INSTANCE_ID,
        'x-weacon-hostname': os.hostname(),
        'x-weacon-agent-version': getVersion(),
        'x-weacon-chunked-messages': '1',
        ...(options.port ? { 'x-weacon-terminal-bridge': '1' } : {}),
      },
    });
    socket = candidate;
    wire = createWsWire(candidate);
    lastReceivedAt = Date.now();
    candidate.on('ping', () => { lastReceivedAt = Date.now(); });
    candidate.on('message', (raw) => {
      try {
        if (socket !== candidate) return;
        lastReceivedAt = Date.now();
        const decoded = wire?.decode(raw.toString(), connectionId);
        if (!decoded) return;
        const message = JSON.parse(decoded) as { type?: string; connectionId?: string; payload?: Record<string, unknown> };
        if (message.type === 'ready' && message.connectionId) {
          if (message.payload?.chunkedMessages === 1) wire?.enableChunks();
          if (reportTimer) clearInterval(reportTimer);
          connectionId = message.connectionId;
          reconnectAttempt = 0;
          if (message.payload?.runtimeReports === 1 && options.port && options.activeChatIds) {
            const report = () => {
              // A half-open channel cannot keep a device falsely online forever.
              if (Date.now() - lastReceivedAt > 45_000) { candidate.terminate(); return; }
              try { send('agent.report', { reportId: ++reportSequence, snapshot: {
                activeChatIds: options.activeChatIds?.(), port: options.reportPort ?? options.port,
                ip: options.ip ?? getLocalIp(), instanceStartedAt: INSTANCE_STARTED_AT,
              } }); } catch { candidate.close(1011, 'runtime report unavailable'); }
            };
            report();
            reportTimer = setInterval(report, 5_000);
            reportTimer.unref();
          } else writeConnectionStatus('visible', 'connected through reverse-ws', 'reverse-ws');
          console.log('[weacon-agent] reverse-ws channel connected');
          resendCompleted();
          for (const action of recovered.splice(0)) launch(action);
          return;
        }
        if (!connectionId || message.connectionId !== connectionId) return;
        if (message.type === 'action') {
          const payload = message.payload ?? {};
          const action: WsAction = {
            actionId: String(payload.actionId ?? ''),
            deliverySeq: Number(payload.deliverySeq),
            actionType: String(payload.actionType ?? ''),
            request: payload.request,
            expiresAt: typeof payload.expiresAt === 'string' ? payload.expiresAt : undefined,
          };
          if (!action.actionId || !action.actionType || !Number.isSafeInteger(action.deliverySeq)) throw new Error('invalid action frame');
          launch(action);
        } else if (message.type === 'action.result-acked') {
          const actionId = String(message.payload?.actionId ?? '');
          const entry = readEntry(actionId);
          if (entry?.state === 'completed' && entry.action.deliverySeq === message.payload?.deliverySeq) {
            // Retain a byte-free receipt: a delayed duplicate must not execute
            // an already acknowledged side effect a second time.
            writeEntry({ action: { ...entry.action, request: undefined }, state: 'completed',
              acknowledged: true, receivedAt: entry.receivedAt ?? new Date().toISOString(), status: 410,
              result: { ok: false, type: entry.action.actionType, error: 'action result already acknowledged' } });
          }
        } else if (message.type === 'agent.report-acked') {
          const sequence = Number(message.payload?.reportId);
          if (Number.isSafeInteger(sequence) && sequence > reportAcknowledged && sequence <= reportSequence) {
            reportAcknowledged = sequence;
            writeConnectionStatus('visible', 'connected through reverse-ws', 'reverse-ws');
          }
        } else if (message.type?.startsWith('terminal.')) {
          terminals?.handle(message.type, message.payload ?? {});
        } else if (message.type === 'agent.event-acked') {
          callbackWaiters.get(String(message.payload?.eventId ?? ''))?.(true);
          callbackWaiters.delete(String(message.payload?.eventId ?? ''));
        }
      } catch (error) {
        console.warn('[weacon-agent] invalid reverse-ws message:', error instanceof Error ? error.message : error);
      }
    });
    candidate.on('close', (code, reason) => {
      if (socket !== candidate) return;
      socket = undefined;
      wire?.stop();
      connectionId = '';
      if (reportTimer) clearInterval(reportTimer);
      terminals?.stop();
      for (const settle of callbackWaiters.values()) settle(false);
      callbackWaiters.clear();
      if (stopped) return;
      const fatal = code === 4003;
      writeConnectionStatus(fatal ? 'fatal' : 'retrying', `reverse-ws disconnected: ${reason.toString() || code}`, 'reverse-ws');
      if (fatal) return;
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(reconnectAttempt++, 6));
      reconnectTimer = setTimeout(connect, Math.round(delay * (0.8 + Math.random() * 0.4)));
      reconnectTimer.unref();
    });
    candidate.on('error', (error) => console.warn('[weacon-agent] reverse-ws error:', error.message));
  };

  connect();
  return {
    stop: () => {
      stopped = true;
      wire?.stop();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (reportTimer) clearInterval(reportTimer);
      terminals?.stop();
      for (const settle of callbackWaiters.values()) settle(false);
      callbackWaiters.clear();
      socket?.close(1000, 'agent shutdown');
    },
    sendCallback: (body) => new Promise<boolean>((resolve) => {
      if (callbackWaiters.has(body.eventId)) return resolve(false);
      if (!send('agent.event', body)) return resolve(false);
      const timer = setTimeout(() => {
        callbackWaiters.delete(body.eventId);
        resolve(false);
      }, 10_000);
      callbackWaiters.set(body.eventId, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
    }),
  };
}
