import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { weaconHome, getAgentId } from './identity.js';
import { targetNotifyExpired, validateNotifyEventId, validateTargetNotify, type TargetNotifyInput } from './notify-target.js';

type Result = { statusCode: number; body: Record<string, unknown> };
interface Envelope { bindingFingerprint: string; input: TargetNotifyInput; attempts: number; nextAttemptAt: number; result?: Result }
function bindingFingerprint(): string {
  return createHash('sha256').update(`${getAgentId()}:${process.env.WEACON_AUTH ?? ''}`).digest('hex');
}
const pending = new Map<string, Promise<Result>>();
let flushing = false;
function directory(): string {
  const dir = path.join(weaconHome(), 'target-notify-outbox');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
function fileOf(id: string): string { return path.join(directory(), `${validateNotifyEventId(id)}.json`); }
function save(envelope: Envelope): void {
  const file = fileOf(envelope.input.eventId);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(envelope), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function queued(input: TargetNotifyInput): Result {
  return { statusCode: 202, body: { ok: true, eventId: input.eventId, status: 'queued',
    recipient: 'target-users', targetUsersEmail: input.targetUsersEmail } };
}
async function platformRequest(input: TargetNotifyInput | Pick<TargetNotifyInput, 'eventId'>, statusOnly = false): Promise<Result> {
  const weaconUrl = process.env.WEACON_URL, auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) return { statusCode: 503, body: { ok: false, error: 'weacon-agent 未连接 Weacon Platform' } };
  const params = new URLSearchParams({ agentId: getAgentId(), eventId: input.eventId });
  const response = await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/notify${statusOnly ? `?${params}` : ''}`, {
    method: statusOnly ? 'GET' : 'POST', redirect: 'error',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    ...(!statusOnly ? { body: JSON.stringify({ ...input, agentId: getAgentId() }) } : {}),
    signal: AbortSignal.timeout(25_000),
  });
  const raw: unknown = await response.json().catch(() => null);
  if (response.status === 404 && !statusOnly) return { statusCode: 404, body: { ok: false, code: 'NOTIFY_PLATFORM_UNSUPPORTED', error: '当前平台尚不支持指定收件人通知，请先升级 Platform' } };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid Platform response');
  return { statusCode: response.status, body: { ...raw, eventId: input.eventId } };
}
async function attempt(envelope: Envelope): Promise<Result> {
  const eventId = envelope.input.eventId;
  if (envelope.result) return envelope.result;
  if (envelope.bindingFingerprint !== bindingFingerprint()) {
    const result = { statusCode: 403, body: { ok: false, eventId, code: 'NOTIFY_BINDING_CHANGED', error: '开发机绑定已变更，原通知已停止投递，请核对后重新发起' } };
    save({ ...envelope, result }); return result;
  }
  const expired = targetNotifyExpired(envelope.input.createdAt);
  if (envelope.attempts > 0 || expired) {
    try {
      const receipt = await platformRequest(envelope.input, true);
      if (receipt.body.ok === true) { fs.unlinkSync(fileOf(eventId)); return receipt; }
      if (expired && !(receipt.statusCode === 404 && receipt.body.code === 'NOTIFY_NOT_FOUND')) {
        envelope.attempts++; envelope.nextAttemptAt = Date.now() + 60_000; save(envelope);
        return { statusCode: 503, body: { ok: false, eventId, status: 'unknown', error: '通知已过发送有效期，之前的投递结果尚待确认，请稍后查询' } };
      }
    } catch {
      if (expired) {
        envelope.attempts++; envelope.nextAttemptAt = Date.now() + 60_000; save(envelope);
        return { statusCode: 503, body: { ok: false, eventId, status: 'unknown', error: '通知投递结果尚待确认，请稍后查询' } };
      }
    }
  }
  if (expired) {
    const result = { statusCode: 410, body: { ok: false, eventId, status: 'expired', error: '通知已超过 10 分钟有效期' } };
    save({ ...envelope, result });
    return result;
  }
  try {
    const result = await platformRequest(envelope.input);
    if (result.statusCode >= 200 && result.statusCode < 300 && result.body.ok === true) {
      fs.unlinkSync(fileOf(eventId));
      return result;
    }
    if (result.statusCode >= 400 && result.statusCode < 500 && ![408, 429].includes(result.statusCode)) {
      save({ ...envelope, result });
      return result;
    }
  } catch { /* Retain the same event after an unknown network result. */ }
  envelope.attempts++;
  envelope.nextAttemptAt = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(envelope.attempts, 6));
  save(envelope);
  return queued(envelope.input);
}
function deliver(envelope: Envelope): Promise<Result> {
  const id = envelope.input.eventId;
  const existing = pending.get(id);
  if (existing) return existing;
  const promise = attempt(envelope).finally(() => pending.delete(id));
  pending.set(id, promise);
  return promise;
}
export async function sendTargetNotify(raw: unknown): Promise<Result> {
  const input = validateTargetNotify(raw);
  if (!process.env.WEACON_URL || !process.env.WEACON_AUTH) return { statusCode: 503, body: { ok: false, eventId: input.eventId, error: 'weacon-agent 未连接 Weacon Platform' } };
  const file = fileOf(input.eventId);
  let envelope: Envelope = { bindingFingerprint: bindingFingerprint(), input, attempts: 0, nextAttemptAt: Date.now() };
  if (fs.existsSync(file)) {
    envelope = JSON.parse(fs.readFileSync(file, 'utf8')) as Envelope;
    if (JSON.stringify(envelope.input) !== JSON.stringify(input)) return { statusCode: 409, body: { ok: false, code: 'NOTIFY_EVENT_CONFLICT', error: 'eventId 已用于其他通知' } };
  } else save(envelope);
  return deliver(envelope);
}
export async function inspectTargetNotify(id: unknown): Promise<Result> {
  const eventId = validateNotifyEventId(id);
  const file = fileOf(eventId);
  if (fs.existsSync(file)) {
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8')) as Envelope;
    if (envelope.result) return envelope.result;
    if (envelope.bindingFingerprint !== bindingFingerprint() || targetNotifyExpired(envelope.input.createdAt)) return deliver(envelope);
    // Check remote first: the previous POST may have been accepted before its response was lost.
    try { const remote = await platformRequest(envelope.input, true); if (remote.body.ok === true) return remote; } catch { /* local queued result below */ }
    return queued(envelope.input);
  }
  try { return await platformRequest({ eventId }, true); }
  catch { return { statusCode: 503, body: { ok: false, eventId, status: 'unknown', error: '无法查询通知结果，请稍后重试' } }; }
}
export async function flushTargetNotifyOutbox(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    for (const name of fs.readdirSync(directory()).filter((v) => /^[0-9a-f-]+\.json$/.test(v))) {
      try {
        const file = path.join(directory(), name);
        const envelope = JSON.parse(fs.readFileSync(file, 'utf8')) as Envelope;
        if (Date.parse(envelope.input.createdAt) < Date.now() - 7 * 86400_000) { fs.unlinkSync(file); continue; }
        if (!envelope.result && envelope.nextAttemptAt <= Date.now()) await deliver(envelope);
      } catch { console.warn('[weacon-target-notify] outbox entry deferred'); }
    }
  } finally { flushing = false; }
}
export function startTargetNotifyOutbox(): () => void {
  void flushTargetNotifyOutbox();
  const timer = setInterval(() => void flushTargetNotifyOutbox(), 3000);
  timer.unref();
  return () => clearInterval(timer);
}
