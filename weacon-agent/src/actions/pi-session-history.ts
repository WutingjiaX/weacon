import type { NativeHistoryEvent } from './session-history.js';
import { sessionRows } from './session-history-jsonl.js';
import { piMessageAttribution } from './message-attribution.js';
import { resolveReadyChatResource, type ChatResourceDescriptor } from './chat-resources.js';
export const PI_ATTACHMENT_MARKER = '<weacon-pi-attachments>';
export const PI_EMPTY_REPLY = 'Pi 没有返回任何内容，请重试。';

/** Only send the provider's message, never its full response, headers or stack. */
export function piErrorText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const text = value.trim()
    .replace(/((?:authorization|cookie)["']?\s*[:=]\s*["']?)[^\r\n"']+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["']?|bearer\s+)[^\s,;}"'&]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[\w-]{10,}/g, '[REDACTED]');
  return text.length > 4000 ? text.slice(0, 4000) + '…' : text;
}

/** The next assistant message can supersede this attempt during Pi auto-retry. */
export function piAssistantFailure(message: Record<string, unknown>): string | undefined {
  if (message.stopReason === 'aborted') return undefined;
  const error = piErrorText(message.errorMessage);
  if (error || message.stopReason === 'error') return error ?? 'Pi 模型请求失败，未返回错误详情。';
  if (message.stopReason === 'toolUse' || textContent(message.content).trim()) return undefined;
  if (Array.isArray(message.content) && message.content.some((part) => part?.type === 'toolCall')) return undefined;
  return PI_EMPTY_REPLY;
}

export function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part) => {
    if (!part || typeof part !== 'object') return [];
    const value = part as Record<string, unknown>;
    return value.type === 'text' && typeof value.text === 'string' ? [value.text] : [];
  }).join('');
}

export function parsePiAttachmentPrompt(chatId: string, text: string): { text: string; resources: ChatResourceDescriptor[] } {
  if (!text.startsWith(PI_ATTACHMENT_MARKER)) return { text, resources: [] };
  const end = text.indexOf('</weacon-pi-attachments>');
  if (end < 0) return { text, resources: [] };
  try {
    const ids = JSON.parse(text.slice(PI_ATTACHMENT_MARKER.length, end)) as unknown;
    const resources = Array.isArray(ids) ? ids.flatMap((id) => {
      try { return [resolveReadyChatResource(chatId, id).descriptor]; } catch { return []; }
    }) : [];
    return { text: text.slice(end + '</weacon-pi-attachments>'.length).replace(/^\n/, ''), resources };
  } catch {
    return { text, resources: [] };
  }
}

export function piAssistantHistoryContent(content: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return [];
  const converted: Array<Record<string, unknown>> = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const part = raw as Record<string, unknown>;
    if (part.type === 'text' && typeof part.text === 'string') {
      converted.push({ type: 'text', text: part.text });
    }
    if (part.type === 'toolCall' && typeof part.id === 'string' && typeof part.name === 'string') {
      converted.push({ type: 'tool_use', id: part.id, name: part.name, input: part.arguments ?? {} });
    }
  }
  return converted;
}


export function readPiFileHistory(file: string, chatId: string, sessionId: string, taskId = '', activeActionId?: string) {
  const events: NativeHistoryEvent[] = [];
  const toolCalls = new Map<string, { tool: string; arguments: unknown }>();
  const actionId = `native-pi:${sessionId}`;
  let seq = 0;
  const rows = sessionRows(file);
  const attribution = piMessageAttribution(rows());
  let turnActionId: string | undefined;
  let failure: { error: string; createdAt?: string; id: string } | undefined;
  // Pi persists every retry. Only the final assistant attempt of each user turn
  // can be a terminal error. Keep the original row time and the callback identity.
  const flushFailure = () => {
    if (failure && failure.id !== activeActionId) {
      events.push({
        action_id: failure.id, type: 'chat-failed', created_at: failure.createdAt,
        payload: { chatId, taskId, sessionId, seq: seq++, native: true, ok: false, error: failure.error },
      });
    }
    failure = undefined;
  };
  for (const row of rows()) {
    try {
      const createdAt = typeof row.timestamp === 'string' ? row.timestamp : undefined;
      if (row.type === 'compaction') {
        const event = { method: 'item/completed', params: { item: { id: row.id ?? `pi-compaction-${seq}`, type: 'contextCompaction', status: 'completed', tokensBefore: row.tokensBefore } } };
        events.push({ action_id: actionId, type: 'progress', payload: { chatId, taskId, sessionId, seq: seq++, event, native: true }, created_at: createdAt });
        continue;
      }
      if (row.type !== 'message') continue;
      const message = row.message && typeof row.message === 'object' ? row.message as Record<string, unknown> : {};
      if (message.role === 'user') {
        flushFailure();
        const identity = attribution.get(String(row.parentId));
        turnActionId = identity?.actionId;
        const parsed = parsePiAttachmentPrompt(chatId, textContent(message.content));
        events.push({ action_id: actionId, type: 'started', payload: { chatId, taskId, sessionId, seq: seq++, text: parsed.text, resources: parsed.resources, nativeMessageId: row.id, messageId: identity?.messageId, native: true }, created_at: createdAt });
      } else if (message.role === 'assistant') {
        for (const part of piAssistantHistoryContent(message.content)) {
          if (part.type !== 'tool_use') continue;
          toolCalls.set(String(part.id), { tool: String(part.name), arguments: part.input });
          const toolEvent = { method: 'item/completed', params: { item: { id: part.id, type: 'mcpToolCall', tool: part.name, arguments: part.input, status: 'completed' } } };
          events.push({ action_id: actionId, type: 'progress', payload: { chatId, taskId, sessionId, seq: seq++, event: toolEvent, native: true }, created_at: createdAt });
        }
        const text = textContent(message.content);
        if (text.trim()) {
          const event = { method: 'item/completed', params: { item: { id: `pi-history-${seq}`, type: 'agentMessage', text } } };
          events.push({ action_id: actionId, type: 'progress', payload: { chatId, taskId, sessionId, seq: seq++, event, native: true }, created_at: createdAt });
        }
        const error = piAssistantFailure(message);
        failure = error ? { error, createdAt, id: turnActionId ?? `${actionId}:failure:${row.id ?? seq}` } : undefined;
      } else if (message.role === 'toolResult') {
        const toolCallId = String(message.toolCallId ?? '');
        const call = toolCalls.get(toolCallId);
        const event = { method: 'item/completed', params: { item: { id: toolCallId, type: 'mcpToolCall', tool: call?.tool, arguments: call?.arguments, result: textContent(message.content), status: message.isError === true ? 'failed' : 'completed' } } };
        events.push({ action_id: actionId, type: 'progress', payload: { chatId, taskId, sessionId, seq: seq++, event, native: true }, created_at: createdAt });
      }
    } catch { /* tolerate a partially-written final line */ }
  }
  flushFailure();
  return { events };
}
