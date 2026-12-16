import fs from 'node:fs';
import type { Writable } from 'node:stream';
import type { ResolvedChatResource } from './chat-resources.js';
import { SteeringRejected, logSteeringFailure } from './chat-steering.js';

export function claudeSteeringContent(text: string, resources: ResolvedChatResource[]): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = text.trim() ? [{ type: 'text', text }] : [];
  for (const resource of resources) {
    if (resource.descriptor.kind !== 'image' || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(resource.descriptor.mimeType)) throw new SteeringRejected('UNSUPPORTED_RESOURCE');
    content.push({ type: 'image', source: { type: 'base64', media_type: resource.descriptor.mimeType, data: fs.readFileSync(resource.absolutePath).toString('base64') } });
  }
  if (!content.length) throw new SteeringRejected('EMPTY_MESSAGE');
  return content;
}
/** The pipe write is not an acknowledgement. Only a replayed user UUID confirms receipt. */
export class ClaudeSteering {
  private pending = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; timedOut: boolean; lateAck?: () => void | Promise<unknown> }>();
  private closing = false;
  private awaitingAssistant = new Set<string>();
  private settleTimer?: ReturnType<typeof setTimeout>;
  private resultWaiting = false;
  constructor(private readonly input: Writable, private readonly timeoutMs = 30_000) {
    input.on('error', this.onError);
  }
  private onError = (error: Error): void => { for (const id of this.pending.keys()) this.fail(id, error); };
  get canSteer(): boolean { return !this.closing && this.input.writable && !this.input.writableEnded && !this.input.destroyed; }
  send(messageId: string, sessionId: string, content: Array<Record<string, unknown>>, lateAck?: () => void | Promise<unknown>): Promise<void> {
    if (!this.canSteer) throw new SteeringRejected('INPUT_CLOSED');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(messageId);
        if (entry) entry.timedOut = true;
        reject(new Error('ACK_TIMEOUT'));
        if (this.resultWaiting && [...this.pending.values()].every((item) => item.timedOut)) this.close();
      }, this.timeoutMs);
      this.pending.set(messageId, { resolve, reject, timer, timedOut: false, lateAck });
      try {
        this.input.write(`${JSON.stringify({ type: 'user', uuid: messageId, session_id: sessionId, message: { role: 'user', content } })}\n`, (error) => {
          if (error) this.fail(messageId, error);
        });
      } catch (error) { this.fail(messageId, error instanceof Error ? error : new Error(String(error))); }
    });
  }
  observe(event: Record<string, unknown>): void {
    if (event.type === 'assistant' && !event.parent_tool_use_id) {
      this.awaitingAssistant.clear();
      if (this.settleTimer) clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
    if (event.type !== 'user' || typeof event.uuid !== 'string') return;
    const pending = this.pending.get(event.uuid);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(event.uuid);
    this.awaitingAssistant.add(event.uuid);
    this.resultWaiting = false; // Replay schedules new model work; await its result.
    if (pending.timedOut) {
      try { void Promise.resolve(pending.lateAck?.()).catch((error) => logSteeringFailure('late-ack-observer', { messageId: event.uuid }, error)); }
      catch (error) { logSteeringFailure('late-ack-observer', { messageId: event.uuid }, error); }
    } else pending.resolve();
  }
  result(userMessageId?: string): void {
    if (userMessageId) this.awaitingAssistant.delete(userMessageId);
    if (this.pending.size || this.awaitingAssistant.size) {
      this.resultWaiting = true;
      // A replay immediately followed by the previous input's result is not
      // completion of the injected input. Bound anomalous CLI silence.
      if (!this.settleTimer) this.settleTimer = setTimeout(() => this.close(), 120_000);
      return;
    }
    this.close();
  }
  private close(): void {
    if (this.closing) return;
    this.closing = true;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    if (!this.input.writableEnded && !this.input.destroyed) this.input.end();
  }
  private fail(id: string, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    pending.reject(error);
    if (this.resultWaiting && !this.pending.size) this.close();
  }
  dispose(): void {
    this.closing = true;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    for (const id of this.pending.keys()) this.fail(id, new Error('PROCESS_EXITED_BEFORE_ACK'));
  }
}
