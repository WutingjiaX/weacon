import fs from 'node:fs';
import path from 'node:path';
import { ActionLogWriter } from './action-log-writer.js';
import { boundedLogData } from './action-log-data.js';
import { weaconHome } from './identity.js';
import type { ActionRequest, ActionResult } from './actions/index.js';
import type { ActionStage } from './callback.js';

/**
 * Local, on-disk audit log for every /action call this agent handles.
 *
 * Layout: ~/.weacon/agent-log/<YYYY-MM-DD>/actions.log — one file per (local)
 * day, appended to. Each line is one JSON object (JSON Lines), so a whole day's
 * activity is one greppable/`jq`-able file and the platform-side execution
 * record has a local counterpart for post-mortem debugging.
 *
 * Three kinds of events make up an action's timeline, all sharing one actionId:
 *   - `request`  — the parsed { type, actionId, payload } we received (input)
 *   - `callback` — each staged callback we emit (started/progress/done/failed)
 *   - `response` — the ActionResult we returned + durationMs (output)
 *
 * Best-effort by design: a logging failure NEVER interferes with the action —
 * a bounded asynchronous writer preserves process order without blocking HTTP.
 * Overflow/write failures are counted; graceful shutdown performs a bounded flush.
 */

export type LogLevel = 'info' | 'warn' | 'error';

/** One line in the daily action log. */
export interface LogEntry {
  /** ISO-8601 timestamp of the event. */
  ts: string;
  /** Platform-minted action id (empty for standalone/direct calls). */
  actionId?: string;
  /** The action kind, e.g. 'repo-clone' (best-effort; may be empty). */
  actionType?: string;
  level: LogLevel;
  /** Event stage: request | response | callback:<stage> | msg. */
  stage: string;
  /** Optional human-readable message (used by logMsg). */
  msg?: string;
  /** Structured event data (input/output/stage payload). */
  data?: unknown;
}

export interface ActionHistoryEvent {
  id: number;
  type: string;
  payload: unknown;
  created_at: string;
}

const writer = new ActionLogWriter();
export const actionLogStats = writer.stats;
export const flushActionLogs = (timeoutMs?: number): Promise<boolean> => writer.flush(timeoutMs);
const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const LOG_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Local calendar date as YYYY-MM-DD (used for the per-day directory name). */
function localDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Resolve the destination without touching disk on the action path. */
function logFilePath(now: Date): string {
  const dir = path.join(weaconHome(), 'agent-log', localDate(now));
  return path.join(dir, 'actions.log');
}

/** Read one action timeline from the local JSONL audit log. */
export async function readActionHistory(actionId: string): Promise<ActionHistoryEvent[]> {
  if (!actionId || actionId.length > 128) return [];
  const root = path.join(weaconHome(), 'agent-log');
  const entries: LogEntry[] = [];
  try {
    await flushActionLogs();
    const file = path.join(root, localDate(new Date()), 'actions.log');
    const input = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 16 * 1024 });
    const needle = JSON.stringify(actionId);
    let pending = '';
    let oversized = false;
    const accept = (line: string) => {
      if (!line.includes(needle)) return;
      try {
        const entry = JSON.parse(line) as LogEntry;
        if (entry.actionId === actionId && typeof entry.stage === 'string' && typeof entry.ts === 'string') entries.push(entry);
      } catch { /* tolerate a partial/corrupt audit line */ }
    };
    try {
      for await (const chunk of input) {
        const text = String(chunk);
        let start = 0;
        while (start < text.length) {
          const newline = text.indexOf('\n', start);
          const end = newline < 0 ? text.length : newline;
          if (!oversized) {
            if (pending.length + end - start > 256 * 1024) { oversized = true; pending = ''; }
            else pending += text.slice(start, end);
          }
          if (newline < 0) break;
          if (!oversized) accept(pending);
          pending = '';
          oversized = false;
          start = newline + 1;
        }
        // Bound CPU and memory even for oversized lines from older agents.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (!oversized && pending) accept(pending);
    } finally { input.destroy(); }
  } catch {
    return [];
  }
  return entries.map((entry, index) => {
    const callbackStage = entry.stage.startsWith('callback:') ? entry.stage.slice('callback:'.length) : null;
    const data = entry.data && typeof entry.data === 'object'
      ? entry.data as Record<string, unknown>
      : {};
    const responseOk = entry.stage === 'response' && typeof data.ok === 'boolean' ? data.ok : null;
    return {
      id: index + 1,
      type: callbackStage ?? (responseOk === null ? entry.stage : responseOk ? 'done' : 'failed'),
      payload: callbackStage ? data.payload : entry.data ?? (entry.msg ? { message: entry.msg } : null),
      created_at: entry.ts,
    };
  });
}

export async function pruneAgentLogs(now = new Date()): Promise<void> {
  const root = path.join(weaconHome(), 'agent-log');
  const cutoff = now.getTime() - LOG_RETENTION_MS;
  try {
    for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
      const directoryTime = new Date(`${entry.name}T00:00:00`).getTime();
      if (Number.isFinite(directoryTime) && directoryTime < cutoff) {
        await fs.promises.rm(path.join(root, entry.name), { recursive: true, force: true });
      }
    }
  } catch { /* Diagnostic cleanup never fails the agent. */ }
}

export function startLogRetention(): () => void {
  let pending = false;
  const cleanup = async () => {
    if (pending) return;
    pending = true;
    try { await pruneAgentLogs(); } finally { pending = false; }
  };
  void cleanup();
  const timer = setInterval(() => void cleanup(), LOG_CLEANUP_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Append one entry to today's action log. `ts` is stamped here if the caller
 * didn't provide one. Best-effort: never throws.
 */
export function logAction(entry: Omit<LogEntry, 'ts'> & { ts?: string }): void {
  try {
    const now = new Date();
    const line: LogEntry = {
      ts: entry.ts ?? now.toISOString(),
      actionId: entry.actionId?.slice(0, 128),
      actionType: entry.actionType?.slice(0, 128),
      level: entry.level,
      stage: entry.stage.slice(0, 128),
      msg: entry.msg?.slice(0, 8 * 1024),
      data: boundedLogData(entry.data),
    };
    writer.enqueue(logFilePath(now), JSON.stringify(line) + '\n');
  } catch { writer.stats.failed += 1; }
}

/** Log the incoming, parsed action request (input). */
export function logRequest(req: ActionRequest): void {
  // update-agent carries the consumed DevBox binding key so weacon-cli can
  // repair its in-memory spawn options. Never persist that credential in the
  // otherwise-complete local action audit log.
  const payload = (() => {
    if (req.type === 'chat-search') {
      const input = req.payload && typeof req.payload === 'object' ? req.payload as Record<string, unknown> : {};
      return { sessionCount: Array.isArray(input.sessions) ? input.sessions.length : 0 };
    }
    if (!req.payload || typeof req.payload !== 'object') return req.payload;
    const safe = { ...(req.payload as Record<string, unknown>) };
    if (req.type === 'task-chat-send-dsh' && safe.operation === 'credentials-update') {
      return { operation: safe.operation, credentialValues: '[REDACTED]' };
    }
    if (safe.operation === 'local-send' && (req.type === 'task-chat-send-dsh' || req.type === 'task-chat-send-antigravity')) delete safe.text;
    if (req.type === 'update-agent' && 'auth' in safe) safe.auth = '[REDACTED]';
    if (req.type === 'file-write' && typeof safe.content === 'string') {
      safe.contentBytes = Buffer.byteLength(safe.content);
      delete safe.content;
    }
    // Binary chat chunks are already checksum-addressed; logging their Base64
    // contents would leak uploads and make the daily JSONL audit unbounded.
    if ((req.type === 'chat-resource' || req.type === 'chat-session-transfer') && 'dataBase64' in safe) safe.dataBase64 = '[REDACTED]';
    return safe;
  })();
  logAction({
    actionId: req.actionId,
    actionType: req.type,
    level: 'info',
    stage: 'request',
    data: { type: req.type, actionId: req.actionId, payload },
  });
}

/** Log the action's final result (output) plus how long runAction took. */
export function logResponse(req: ActionRequest, result: ActionResult, durationMs: number): void {
  const safeResult = (() => {
    if (req.type === 'chat-search') {
      const search = result.result && typeof result.result === 'object' ? result.result as Record<string, unknown> : {};
      return {
        ok: result.ok, type: req.type,
        result: {
          matchCount: Array.isArray(search.matches) ? search.matches.length : 0,
          scannedSessions: search.scannedSessions, missingSessions: search.missingSessions,
          truncated: search.truncated, elapsedMs: search.elapsedMs,
        },
      };
    }
    const operation = req.payload && typeof req.payload === 'object'
      ? (req.payload as Record<string, unknown>).operation
      : undefined;
    if (
      (req.type === 'task-chat-send'
        || req.type === 'task-chat-send-codex'
        || req.type === 'task-chat-send-traex'
        || req.type === 'task-chat-send-pi'
        || req.type === 'task-chat-send-dsh' || req.type === 'task-chat-send-antigravity')
      && operation === 'history'
    ) {
      const history = result.result && typeof result.result === 'object'
        ? result.result as Record<string, unknown>
        : {};
      return {
        ...result,
        result: {
          source: history.source,
          sessionId: history.sessionId,
          sessionPath: history.sessionPath,
          eventCount: Array.isArray(history.events) ? history.events.length : 0,
        },
      };
    }
    if ((req.type === 'file-list' || req.type === 'aiagent-capabilities' || req.type === 'port-list' || req.type === 'repo-list')
      && result.result && typeof result.result === 'object') {
      const details = result.result as Record<string, unknown>;
      return { ok: result.ok, type: req.type, error: result.error, result: {
        entryCount: Array.isArray(details.entries) ? details.entries.length : undefined,
        repoCount: Array.isArray(details.repos) ? details.repos.length : undefined,
        portCount: Array.isArray(details.ports) ? details.ports.length : undefined,
        truncated: details.truncated,
        nextCursor: Boolean(details.nextCursor),
      } };
    }
    if (req.type === 'file-read' && result.result && typeof result.result === 'object') {
      const safePayload = { ...(result.result as Record<string, unknown>) };
      if (typeof safePayload.content === 'string') {
        safePayload.contentBytes = Buffer.byteLength(safePayload.content);
        delete safePayload.content;
      }
      if ('dataBase64' in safePayload) safePayload.dataBase64 = '[REDACTED]';
      return { ...result, result: safePayload };
    }
    if ((req.type !== 'chat-resource' && req.type !== 'chat-session-transfer') || !result.result || typeof result.result !== 'object') return result;
    const safePayload = { ...(result.result as Record<string, unknown>) };
    if ('dataBase64' in safePayload) safePayload.dataBase64 = '[REDACTED]';
    return { ...result, result: safePayload };
  })();
  logAction({
    actionId: req.actionId,
    actionType: req.type,
    level: result.ok ? 'info' : 'error',
    stage: 'response',
    data: { durationMs, ...safeResult },
  });
}

/** Log a staged callback we're about to emit (the action's intermediate progress). */
export function logStage(actionId: string | undefined, actionType: string, stage: ActionStage, payload: unknown): void {
  logAction({
    actionId,
    actionType,
    level: stage === 'failed' ? 'error' : 'info',
    stage: `callback:${stage}`,
    data: { stage, actionType, payload },
  });
}

/** Log an ad-hoc process message from inside an action (useful in standalone, no-callback runs). */
export function logMsg(
  actionId: string | undefined,
  actionType: string,
  msg: string,
  data?: unknown,
  level: LogLevel = 'info',
): void {
  logAction({ actionId, actionType, level, stage: 'msg', msg, data });
}
