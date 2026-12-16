import { createHash } from 'node:crypto';
import { responseMessageText } from '../actions/session-history.js';
import type { HookRecord } from './locator.js';
import { fingerprint, type LocalLocator } from './store.js';
import { getAgentId } from '../identity.js';
import { completionRows } from './completion-reader.js';
import { readPiSessionHeader } from './native-pi.js';
import { localDshEvent, localDshHeader } from './native-dsh.js';
import { textBlocks } from '../dsh/types.js';
import { scanAntigravityCompletion } from './native-antigravity.js';

type Row = Record<string, unknown>;
export interface NativeCompletion { id: string; answer: string; offset: number }
const record = (value: unknown): Row => value && typeof value === 'object' ? value as Row : {};
let capability: { binding: string; until: number; supported: boolean } | undefined;
export class CompletionCapabilityError extends Error {}

/** Keep the optional final answer inside the existing 32 KiB event envelope. */
export function boundCompletionPayload(payload: Record<string, unknown>): void {
  const completion = payload.completion as { id: string; answer: string } | undefined;
  if (!completion) return;
  const fits = (answer: string) => Buffer.byteLength(JSON.stringify({ ...payload, completion: { ...completion, answer } })) <= 32_768;
  if (fits(completion.answer)) return;
  if (!fits('') && typeof payload.firstQuery === 'string') payload.firstQuery = payload.firstQuery.slice(0, 1000);
  const characters = Array.from(completion.answer);
  let low = 0; let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(characters.slice(0, middle).join(''))) low = middle;
    else high = middle - 1;
  }
  completion.answer = characters.slice(0, low).join('');
}

/** Optional protocol extension: old Platforms continue receiving the original events. */
export async function completionNotificationsSupported(): Promise<boolean> {
  const binding = fingerprint();
  if (capability?.binding === binding && capability.until > Date.now()) return capability.supported;
  let supported = false;
  try {
    const response = await fetch(`${process.env.WEACON_URL!.replace(/\/+$/, '')}/api/agents/local-chats/status?agentId=${encodeURIComponent(getAgentId())}`, {
      headers: { authorization: `Bearer ${process.env.WEACON_AUTH}` }, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    const body = await response.json() as { ok?: boolean; completionNotifications?: number };
    if (!response.ok || body.ok !== true) throw new Error('completion capability unavailable');
    supported = response.ok && body.ok === true && body.completionNotifications === 1;
  } catch { throw new CompletionCapabilityError('Platform completion capability is temporarily unavailable'); }
  capability = { binding, until: Date.now() + 60_000, supported };
  return supported;
}

export interface CompletionScan {
  cursor: NonNullable<LocalLocator['completionCursor']>;
  completion?: NativeCompletion;
}

/** Read each native record from a durable boundary, retaining only bounded text.
 * Stop timestamps fence delayed hooks; explicit completed rounds are drained in order.
 */
export async function scanNativeCompletion(locator: LocalLocator, hook: HookRecord): Promise<CompletionScan | undefined> {
  if (locator.provider === 'antigravity') return scanAntigravityCompletion(locator);
  if (!['Stop', 'NativeUpdate'].includes(hook.event)) return;
  const cursor = { offset: locator.notifiedCompletionOffset ?? 0, answer: '', turnId: '',
    ...structuredClone(locator.completionCursor), more: false } as CompletionScan['cursor'];
  const since = Date.parse(locator.notificationsSince ?? hook.observedAt);
  const until = Date.parse(hook.observedAt);
  const piHeader = locator.provider === 'pi' ? readPiSessionHeader(locator.nativeFile!) : undefined;
  if (piHeader && piHeader.id !== locator.sessionId) throw new Error('native session identity mismatch');
  const eligible = (value: NativeCompletion) => value.offset > (locator.notifiedCompletionOffset ?? 0)
    && value.id !== locator.lastNotifiedCompletionId;
  const finish = (identity: unknown, at: number, offset: number): NativeCompletion | undefined => {
    if (at < since || !cursor.answer.trim()) return;
    const id = createHash('sha256').update(JSON.stringify([locator.provider, locator.sessionId, identity || offset])).digest('hex');
    return { id, answer: cursor.answer.trim().slice(0, 4000), offset };
  };
  const complete = (value: NativeCompletion, more: boolean): CompletionScan => ({ completion: value,
    cursor: { offset: value.offset, answer: '', turnId: '', more, completed: true } });
  for await (const entry of completionRows(locator, cursor.offset)) {
    const row = entry.row;
    if (!row) { cursor.offset = entry.offset; continue; }
    if (locator.provider === 'dsh') {
      if (cursor.offset === 0 && row.type === 'session') {
        cursor.dshOwnRows = !localDshHeader(row, locator.sessionId).isSeeded;
        cursor.offset = entry.offset;
        continue;
      }
      const event = localDshEvent(row);
      if (event && Number(event.time) > until) { cursor.more = true; break; }
      cursor.offset = entry.offset;
      if (!event) continue;
      if (event.type === 'session/end-seed' && event.data.inherited === true) cursor.dshOwnRows = true;
      if (!cursor.dshOwnRows) continue;
      if (event.type === 'turn/start') {
        cursor.turnId = String(event.data.turn);
        cursor.answer = '';
        cursor.completed = false;
      }
      if (cursor.turnId && event.type === 'assistant/message' && event.surfaceOp !== 'replace') {
        const answer = textBlocks(record(event.data.message).content).trim();
        if (answer) cursor.answer = answer.slice(0, 4000);
      }
      if (event.type === 'turn/end') {
        const finished = cursor.turnId === String(event.data.turn) && record(event.data.reason).kind === 'completed';
        const value = finished ? finish(event.seq, Number(event.time), entry.offset) : undefined;
        cursor.answer = ''; cursor.turnId = '';
        if (value && eligible(value)) {
          const result = complete(value, entry.offset < entry.size);
          result.cursor.dshOwnRows = true;
          return result;
        }
      }
      continue;
    }
    const at = Date.parse(String(row.timestamp ?? ''));
    if (Number.isFinite(at) && at > until) { cursor.more = true; break; }
    cursor.offset = entry.offset;
    if (!Number.isFinite(at)) continue;
    const payload = record(row.payload);
    if (locator.provider === 'claude-code') {
      if (row.isSidechain === true || row.parent_tool_use_id || row.parentSessionId) continue;
      const message = record(row.message);
      if (row.type === 'user' && row.isMeta !== true && responseMessageText(message.content).trim()) {
        const stop = Date.parse(locator.lastNativeStopAt ?? '');
        if (cursor.pending && stop >= cursor.pending.timestamp && stop < at && eligible(cursor.pending)) {
          return complete(cursor.pending, true);
        }
        cursor.answer = ''; cursor.pending = undefined; cursor.completed = false;
      }
      if (row.type !== 'assistant') continue;
      cursor.completed = false;
      cursor.answer = responseMessageText(message.content).trim().slice(0, 4000);
      if (message.stop_reason === 'tool_use' || row.isApiErrorMessage === true) { cursor.pending = undefined; continue; }
      const value = finish(row.uuid || message.id, at, entry.offset);
      if (value && eligible(value) && ['end_turn', 'stop_sequence'].includes(String(message.stop_reason))) {
        return complete(value, entry.offset < entry.size);
      }
      cursor.pending = value && message.stop_reason == null ? { ...value, timestamp: at } : undefined;
    } else if (locator.provider === 'pi') {
      const message = record(row.message);
      if (row.type === 'message' && message.role === 'user') { cursor.answer = ''; cursor.turnId = String(row.id ?? ''); cursor.completed = false; }
      if (row.type === 'message' && message.role === 'assistant') {
        cursor.answer = ['stop', 'length'].includes(String(message.stopReason)) ? responseMessageText(message.content).trim().slice(0, 4000) : '';
      }
      if (row.type === 'custom' && row.customType === 'weacon-local-settled') {
        const data = record(row.data);
        // Native forks copy entries, IDs and timestamps. Scoped markers belong
        // only to their original session; legacy markers are safe only in a root session.
        const ownCompletion = data.sessionId === locator.sessionId
          || (data.sessionId === undefined && !piHeader?.parentSession);
        const value = ownCompletion ? finish(row.id || cursor.turnId, at, entry.offset) : undefined;
        cursor.answer = ''; cursor.turnId = '';
        if (value && eligible(value)) return complete(value, entry.offset < entry.size);
      }
    } else {
      if (row.type === 'event_msg' && ['task_started', 'turn_aborted', 'task_interrupted', 'error'].includes(String(payload.type))) {
        cursor.answer = ''; cursor.turnId = String(payload.turn_id ?? ''); cursor.completed = false;
      }
      if (row.type === 'event_msg' && payload.type === 'agent_message' && typeof payload.message === 'string') cursor.answer = payload.message.trim().slice(0, 4000);
      if (row.type === 'response_item' && payload.role === 'assistant') cursor.answer = responseMessageText(payload.content).trim().slice(0, 4000);
      const item = record(payload.item);
      if (row.type === 'event_msg' && payload.type === 'item_completed'
        && String(item.type).toLowerCase().replaceAll('_', '') === 'agentmessage') {
        cursor.answer = (responseMessageText(item.content) || String(item.text ?? '')).trim().slice(0, 4000);
      }
      if (row.type === 'event_msg' && ['task_complete', 'task_completed'].includes(String(payload.type))) {
        if (typeof payload.last_agent_message === 'string' && payload.last_agent_message.trim()) cursor.answer = payload.last_agent_message.trim().slice(0, 4000);
        const value = finish(payload.turn_id || cursor.turnId, at, entry.offset);
        cursor.answer = ''; cursor.turnId = '';
        if (value && eligible(value)) return complete(value, entry.offset < entry.size);
      }
    }
  }
  if (cursor.pending && eligible(cursor.pending)
    && (hook.event === 'Stop' || Date.parse(locator.lastNativeStopAt ?? '') >= cursor.pending.timestamp)) {
    return { completion: cursor.pending, cursor: { offset: cursor.offset, answer: '', turnId: '', more: cursor.more, completed: true } };
  }
  return { cursor };
}

export async function nativeCompletion(locator: LocalLocator, hook: HookRecord): Promise<NativeCompletion | undefined> {
  return (await scanNativeCompletion(locator, hook))?.completion;
}
