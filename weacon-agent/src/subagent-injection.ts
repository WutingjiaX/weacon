import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tasksRoot } from './identity.js';
import type { ActionResult } from './actions/index.js';

const inflight = new Map<string, Promise<ActionResult>>();
const safeId = /^[a-zA-Z0-9_-]{1,128}$/;

/** A durable lifecycle callback also proves acceptance if the action response was lost. */
export function acknowledgeSubagentInjection(event: { actionId?: string; actionType: string; stage: string; payload?: unknown }): void {
  const resume = event.actionId?.startsWith('subagent-resume-');
  const agentMention = event.actionId?.startsWith('agent-mention-');
  if ((!resume && !agentMention && !event.actionId?.startsWith('subagent-result-')) || !['started', 'chat-done', 'chat-failed'].includes(event.stage)) return;
  const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
  // Keep legacy stable IDs readable; new transport attempts share one logical ledger.
  const injectionId = agentMention ? event.actionId! : event.actionId!.slice((resume ? 'subagent-resume-' : 'subagent-result-').length).replace(/__attempt_[a-f0-9]{16}$/, '');
  const ids = [String(payload.taskId ?? ''), String(payload.chatId ?? ''), injectionId];
  if (!ids.every((id) => safeId.test(id))) return;
  const file = path.join(tasksRoot(), ids[0], resume ? 'subagent-resumes' : 'subagent-injections', ids[1], `${ids[2]}.json`);
  if (!fs.existsSync(file)) return;
  const temp = `${file}.callback.tmp`;
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(temp, JSON.stringify({ ...saved, result: { ok: true, type: event.actionType, result: { started: true, sessionId: payload.sessionId } } }), { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** Lost HTTP acknowledgements must not create a second result turn (also after Agent restart). */
export async function dispatchSubagentInjection(
  type: string, payload: Record<string, unknown>, dispatch: () => Promise<ActionResult>,
): Promise<ActionResult> {
  const resume = Boolean(payload.subagentRequestId);
  if (!payload.subagentInjectionId && !resume) return dispatch();
  const taskId = String(payload.taskId ?? '');
  const chatId = String(payload.chatId ?? '');
  const injectionId = String(resume ? payload.subagentRequestId : payload.subagentInjectionId);
  if (![taskId, chatId, injectionId].every((id) => safeId.test(id))) return { ok: false, type, error: 'invalid subchat injection identity' };
  const file = path.join(tasksRoot(), taskId, resume ? 'subagent-resumes' : 'subagent-injections', chatId, `${injectionId}.json`);
  const payloadHash = resume ? createHash('sha256').update(JSON.stringify([type, taskId, chatId, payload.sessionId, payload.text])).digest('hex') : undefined;
  const running = inflight.get(file);
  if (running) {
    if (resume && JSON.parse(fs.readFileSync(file, 'utf8')).payloadHash !== payloadHash) return { ok: false, type, error: 'subagent requestId was already used for different content' };
    return running;
  }
  const operation = (async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { result?: ActionResult; payloadHash?: string };
      if (resume && saved.payloadHash !== payloadHash) return { ok: false, type, error: 'subagent requestId was already used for different content' };
      // A crash between reservation and acknowledgement is ambiguous; never blindly replay.
      return saved.result ?? { ok: false, type, error: 'subchat injection acceptance is unknown; reconcile the original action before retrying', result: { acceptance: 'unknown' } };
    }
    fs.writeFileSync(file, JSON.stringify({ status: 'accepting', payloadHash }), { mode: 0o600, flag: 'wx' });
    let result: ActionResult;
    try { result = await dispatch(); }
    catch (error) { return { ok: false, type, error: String(error), result: { acceptance: 'unknown' } }; }
    if (result.ok) {
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ result, payloadHash }), { mode: 0o600 });
      fs.renameSync(temp, file);
    } else fs.unlinkSync(file); // Explicit rejection (e.g. active turn) remains retryable.
    return result;
  })();
  inflight.set(file, operation);
  try { return await operation; } finally { inflight.delete(file); }
}
