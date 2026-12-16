import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { completionRows } from './completion-reader.js';
import type { CompletionScan } from './completion.js';
import type { HookRecord } from './locator.js';
import type { LocalLocator } from './store.js';

const NATIVE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;

type NativeInvocation = { kind: 'native-invocation'; initialNumSteps: number };
type NativeStop = { kind: 'native-stop'; fullyIdle: boolean; success: boolean };
type AcpStart = { kind: 'acp-start'; runId: string; startOffset: number; launcherPid?: number };
type AcpStop = { kind: 'acp-stop'; runId: string; success: boolean; answerHash?: string };
export type AntigravityObservation = NativeInvocation | NativeStop | { kind: 'native-idle' } | AcpStart | AcpStop;
type Start = (NativeInvocation | AcpStart) & { observedAt: string };
interface AntigravityCompletionProof { id: string; start: Start; observedAt: string; answerHash?: string; nativeIdleConfirmed?: true }
interface NativeActivity {
  invocations: Array<NativeInvocation & { observedAt: string }>;
  stops: Array<NativeStop & { id: string; observedAt: string }>;
  idleTimes: string[];
  settledAt?: string;
}
export interface AntigravityActivity {
  phase: 'idle' | 'running' | 'unknown';
  observedAt: string;
  sessionStartedAt?: string;
  start?: Start;
  pending?: AntigravityCompletionProof[];
  unmatchedAcpStop?: AcpStop & { id: string; observedAt: string };
  lastAcpRunId?: string;
  native?: NativeActivity;
}

function index(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validAntigravityObservation(value: unknown): value is AntigravityObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  switch (data.kind) {
    case 'native-invocation': return Object.keys(data).length === 2 && index(data.initialNumSteps);
    case 'native-stop': return Object.keys(data).length === 3 && typeof data.fullyIdle === 'boolean'
      && typeof data.success === 'boolean' && (!data.success || data.fullyIdle);
    case 'native-idle': return Object.keys(data).length === 1;
    case 'acp-start': return Object.keys(data).length === (data.launcherPid === undefined ? 3 : 4)
      && typeof data.runId === 'string' && NATIVE_ID.test(data.runId) && index(data.startOffset)
      && (data.launcherPid === undefined || (index(data.launcherPid) && data.launcherPid > 0 && data.launcherPid <= 0x7fffffff));
    case 'acp-stop': return Object.keys(data).length === (data.answerHash === undefined ? 3 : 4)
      && typeof data.runId === 'string' && NATIVE_ID.test(data.runId) && typeof data.success === 'boolean'
      && (data.answerHash === undefined || (typeof data.answerHash === 'string' && HASH.test(data.answerHash)));
    default: return false;
  }
}

function later(a: string, b: string) { return Date.parse(a) >= Date.parse(b); }

function rememberAntigravityCompletion(activity: AntigravityActivity, proof: AntigravityCompletionProof, processedId?: string): void {
  const pending = activity.pending ?? [];
  const unprocessed = pending.slice(pending.findIndex((item) => item.id === processedId) + 1);
  if (unprocessed.some((item) => item.id === proof.id)) return;
  if (unprocessed.length >= 4_000) throw new Error('Antigravity finish evidence is awaiting completion delivery');
  activity.pending = [...unprocessed, proof];
}

const MAX_NATIVE_OBSERVATIONS = 256;

function launcherExited(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function observeNativeActivity(locator: LocalLocator, hook: HookRecord,
  evidence: NativeInvocation | NativeStop | { kind: 'native-idle' }): void {
  let old = locator.antigravityActivity;
  if (old?.start?.kind === 'acp-start') {
    const start = old.start;
    if (evidence.kind === 'native-idle' || !later(hook.observedAt, start.observedAt)
      || !start.launcherPid || !launcherExited(start.launcherPid)) return;
    // A resumed terminal may supply invocation evidence without a SessionStart hook.
    old = { ...old, phase: 'unknown', native: undefined, start: undefined, lastAcpRunId: start.runId, sessionStartedAt: start.observedAt };
  }
  const previous = old?.native;
  const native = { invocations: [], stops: [], idleTimes: [], ...previous };
  const { observedAt } = hook;
  if (native.settledAt && later(native.settledAt, observedAt)) return;
  const activity: AntigravityActivity = { phase: 'unknown', ...old, observedAt: old?.observedAt ?? observedAt, native };
  if (evidence.kind === 'native-invocation') {
    native.invocations = [...native.invocations.filter(item => item.observedAt !== observedAt || item.initialNumSteps !== evidence.initialNumSteps),
      { ...evidence, observedAt }].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt)).slice(-MAX_NATIVE_OBSERVATIONS);
  } else if (evidence.kind === 'native-stop') {
    if (!native.stops.some(stop => stop.id === hook.eventId)) {
      native.stops = [...native.stops, { ...evidence, id: hook.eventId, observedAt }]
        .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt)).slice(-MAX_NATIVE_OBSERVATIONS);
    }
  } else {
    native.idleTimes = [...new Set([...native.idleTimes, observedAt])].sort().slice(-MAX_NATIVE_OBSERVATIONS);
  }
  if (!old || later(observedAt, old.observedAt)) {
    activity.observedAt = observedAt;
    activity.phase = evidence.kind === 'native-idle' ? 'idle'
      : evidence.kind === 'native-stop' && evidence.fullyIdle ? 'unknown' : 'running';
  }
  for (const idleAt of native.idleTimes) {
    const stop = native.stops.filter(item => later(idleAt, item.observedAt)).at(-1);
    if (!stop) continue;
    const start = native.invocations.filter(item => later(idleAt, item.observedAt)).at(-1);
    if ((start && !later(stop.observedAt, start.observedAt)) || (stop.success && !start)) continue;
    const previouslyFailed = start && native.stops.some(item => item.id !== stop.id && item.fullyIdle && !item.success
      && later(stop.observedAt, item.observedAt) && later(item.observedAt, start.observedAt));
    if (stop.success && start && !previouslyFailed) rememberAntigravityCompletion(activity,
      { id: stop.id, start, observedAt: idleAt, nativeIdleConfirmed: true }, locator.completionCursor?.antigravityStopId);
    // The Stop hook executes before other handlers can continue the run. Only
    // the terminal's subsequent idle state can settle a successful candidate.
    native.settledAt = idleAt;
    native.invocations = native.invocations.filter(item => !later(idleAt, item.observedAt));
    native.stops = native.stops.filter(item => !later(idleAt, item.observedAt));
  }
  if (native.settledAt) native.idleTimes = native.idleTimes.filter(time => !later(native.settledAt!, time));
  locator.antigravityActivity = activity;
}

/** Store completion proof before any asynchronous upload. The transcript remains the source of the answer. */
export function observeAntigravity(locator: LocalLocator, hook: HookRecord): void {
  if (locator.provider !== 'antigravity') return;
  const old = locator.antigravityActivity;
  if (hook.event === 'SessionStart') {
    if (old && later(old.observedAt, hook.observedAt)) return;
    // Resuming can follow a process exit with no Stop. Keep confirmed answers
    // queued, while fencing observations from the abandoned execution.
    locator.antigravityActivity = {
      phase: 'unknown',
      observedAt: hook.observedAt,
      sessionStartedAt: hook.observedAt,
      pending: old?.pending,
      lastAcpRunId: old?.start?.kind === 'acp-start' ? old.start.runId : old?.lastAcpRunId,
    };
    return;
  }
  if (old?.sessionStartedAt && !later(hook.observedAt, old.sessionStartedAt)) return;
  const evidence = hook.antigravity;
  if (evidence?.kind === 'native-invocation' || evidence?.kind === 'native-stop' || evidence?.kind === 'native-idle') {
    observeNativeActivity(locator, hook, evidence);
    return;
  }
  if (!['PreInvocation', 'PostInvocation', 'Stop'].includes(hook.event)) return;
  if ((evidence?.kind === 'acp-start' || evidence?.kind === 'acp-stop') && old?.lastAcpRunId === evidence.runId) return;
  const activity: AntigravityActivity = { phase: 'unknown', ...old, observedAt: hook.observedAt };
  const unmatched = old?.unmatchedAcpStop;
  if (hook.event === 'PreInvocation' && evidence?.kind === 'acp-start' && unmatched?.runId === evidence.runId
    && later(unmatched.observedAt, hook.observedAt)) {
    // The launcher may observe the start before a new transcript exists.
    // The queue can then deliver the exact run's Stop before its start.
    const start = { ...evidence, observedAt: hook.observedAt };
    if (unmatched.success && unmatched.answerHash) rememberAntigravityCompletion(activity,
      { id: unmatched.id, observedAt: unmatched.observedAt, answerHash: unmatched.answerHash, start }, locator.completionCursor?.antigravityStopId);
    activity.observedAt = old?.observedAt ?? unmatched.observedAt;
    if (later(unmatched.observedAt, activity.observedAt)) {
      activity.observedAt = unmatched.observedAt;
      activity.phase = 'idle';
      activity.start = undefined;
    }
    delete activity.unmatchedAcpStop;
    activity.lastAcpRunId = evidence.runId;
    locator.antigravityActivity = activity;
    return;
  }
  if (old && !later(hook.observedAt, old.observedAt)) return;
  if (hook.event === 'PreInvocation') {
    activity.phase = 'running';
    if (evidence?.kind === 'acp-start') {
      activity.start = { ...evidence, observedAt: hook.observedAt };
    } else {
      activity.start = undefined;
    }
  } else if (hook.event === 'Stop') {
    const start = old?.start;
    const isAcp = evidence?.kind === 'acp-stop' && start?.kind === 'acp-start' && start.runId === evidence.runId;
    if (evidence?.kind === 'acp-stop' && !isAcp) {
      // A terminal callback for another ACP run cannot complete or clear the active run.
      if (!start && (!unmatched || later(hook.observedAt, unmatched.observedAt))) {
        activity.unmatchedAcpStop = { ...evidence, id: hook.eventId, observedAt: hook.observedAt };
        locator.antigravityActivity = activity;
      }
      return;
    }
    activity.phase = isAcp ? 'idle' : 'unknown';
    if (isAcp) activity.lastAcpRunId = evidence.runId;
    activity.start = undefined;
    if (start && isAcp && evidence.success && evidence.answerHash) {
      const proof: AntigravityCompletionProof = { id: hook.eventId, start, observedAt: hook.observedAt, answerHash: evidence.answerHash };
      rememberAntigravityCompletion(activity, proof, locator.completionCursor?.antigravityStopId);
    }
  }
  locator.antigravityActivity = activity;
}

export function antigravityRuntimeState(locator: LocalLocator): 'running' | 'idle' | 'unknown' {
  const activity = locator.antigravityActivity;
  if (!activity) return 'unknown';
  if (activity.phase === 'running' && Date.now() - Math.max(Date.parse(activity.observedAt), locator.nativeMtime ?? 0) > 5 * 60_000) return 'unknown';
  return activity.phase;
}

/** The CLI assigns a conversation-specific transcript path. The managed ACP event cache uses another layout. */
export function antigravityTranscriptPath(home: string, sessionId: string): string | null {
  return NATIVE_ID.test(sessionId) ? path.join(home, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl') : null;
}

export function locateAntigravitySessionFile(sessionId: string, home: string): string | null {
  const file = antigravityTranscriptPath(home, sessionId);
  if (!file) return null;
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && fs.realpathSync(file) === file ? file : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isAntigravityNativeUserInput(row: Record<string, unknown>): boolean {
  return row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && row.status === 'DONE';
}

export function antigravityNativeUserQuery(row: Record<string, unknown>): string | undefined {
  return isAntigravityNativeUserInput(row)
    && typeof row.content === 'string' ? row.content.trim() || undefined : undefined;
}

function antigravityNativeAnswer(row: Record<string, unknown>): string | undefined {
  return row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && row.status === 'DONE'
    && typeof row.content === 'string' && row.content.trim() ? row.content : undefined;
}

export function antigravityAnswerHash(answer: string): string {
  return createHash('sha256').update(answer.replaceAll('\r\n', '\n').trim()).digest('hex');
}

/** A normal Stop authorizes only the answer after its invocation boundary.
 * Keep unpaired evidence durable when the native log has not finished writing.
 */
export async function scanAntigravityCompletion(locator: LocalLocator): Promise<CompletionScan | undefined> {
  const activity = locator.antigravityActivity;
  const pending = activity?.pending ?? [];
  if (!pending.length) return;
  let cursor: CompletionScan['cursor'] = { offset: locator.notifiedCompletionOffset ?? 0, answer: '', turnId: '',
    ...locator.completionCursor, more: false, completed: false };
  const proofIndex = pending.findIndex((item) => item.id === cursor.antigravityStopId) + 1;
  for (let i = proofIndex; i < pending.length; i++) {
    const proof = pending[i];
    const start = proof.start;
    const since = Date.parse(locator.notificationsSince ?? start.observedAt);
    if (Date.parse(proof.observedAt) < since || (start.kind === 'native-invocation' && !proof.nativeIdleConfirmed)) {
      cursor.antigravityStopId = proof.id;
      continue;
    }
    const next = pending[i + 1]?.start ?? activity?.start;
    const hasNext = next && later(next.observedAt, proof.observedAt);
    let offset = Math.max(cursor.offset, start.kind === 'acp-start' ? start.startOffset : 0);
    let candidate: { answer: string; offset: number; step: number; timestamp?: string } | undefined;
    let beyond = false;
    let sawAcpUser = false;
    for await (const entry of completionRows(locator, offset)) {
      const row = entry.row;
      if (!row || !index(row.step_index)) continue;
      if (row.conversationId !== undefined && row.conversationId !== locator.sessionId) throw new Error('native session identity mismatch');
      if (start.kind === 'native-invocation' && row.step_index < start.initialNumSteps) { offset = entry.offset; continue; }
      const timestamp = typeof row.created_at === 'string' ? row.created_at : undefined;
      const user = isAntigravityNativeUserInput(row);
      if (hasNext && ((next.kind === 'acp-start' && entry.offset > next.startOffset)
        || (next.kind === 'native-invocation' && row.step_index >= next.initialNumSteps))
        || (timestamp && Number.isFinite(Date.parse(timestamp)) && Date.parse(timestamp) > Date.parse(proof.observedAt))
        || (user && (start.kind === 'native-invocation' || sawAcpUser))) {
        beyond = true;
        break;
      }
      if (start.kind === 'acp-start') sawAcpUser ||= user;
      const answer = antigravityNativeAnswer(row);
      if (!answer || (row.tool_calls !== undefined && (!Array.isArray(row.tool_calls) || row.tool_calls.length))
        || (proof.answerHash && antigravityAnswerHash(answer) !== proof.answerHash)) continue;
      candidate = { answer, offset: entry.offset, step: row.step_index, timestamp };
    }
    if (!candidate && !beyond) return { cursor: { ...cursor, offset } };
    cursor = { ...cursor, offset: candidate?.offset ?? offset, antigravityStopId: proof.id,
      more: i + 1 < pending.length, completed: Boolean(candidate) };
    if (candidate) {
      const id = createHash('sha256').update(JSON.stringify([locator.provider, locator.sessionId, candidate.step, candidate.timestamp ?? candidate.offset])).digest('hex');
      if (candidate.offset > (locator.notifiedCompletionOffset ?? 0) && locator.lastNotifiedCompletionId !== id) {
        return { cursor, completion: { id, answer: candidate.answer.trim().slice(0, 4000), offset: candidate.offset } };
      }
    }
  }
  return { cursor };
}

export async function* localAntigravityMessages(locator: LocalLocator, signal?: AbortSignal) {
  for await (const { row, offset } of completionRows(locator, 0, signal)) {
    if (!row) continue;
    if (row.conversationId !== undefined && row.conversationId !== locator.sessionId) throw new Error('native session identity mismatch');
    const user = antigravityNativeUserQuery(row);
    const agent = antigravityNativeAnswer(row);
    if (!user && !agent) continue;
    const id = `agy-local-${Number.isSafeInteger(row.step_index) ? row.step_index : offset}`;
    const createdAt = typeof row.created_at === 'string' ? row.created_at : undefined;
    if (user) yield { id, role: 'user' as const, text: user, createdAt };
    else if (agent) yield { id, role: 'assistant' as const, text: agent, createdAt };
  }
}

export async function readLocalAntigravityHistory(locator: LocalLocator) {
  const events: Record<string, unknown>[] = [];
  for await (const { id, role, text } of localAntigravityMessages(locator)) {
    events.push({ method: 'item/completed', params: { item: role === 'user'
      ? { id, type: 'userMessage', text, content: [{ type: 'text', text }] }
      : { id, type: 'agentMessage', text } } });
  }
  return { sessionId: locator.sessionId, events };
}
