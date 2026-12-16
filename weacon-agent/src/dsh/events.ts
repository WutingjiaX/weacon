import { record, textBlocks, type Row, type NativeEvent } from './types.js';

export function dshPlatformEvent(event: NativeEvent): Row | null {
  const data = record(event.data);
  const id = `dsh:${event.seq}`;
  if (event.type === 'assistant/message' && event.surfaceOp !== 'replace') {
    const text = textBlocks(record(data.message).content);
    return text ? { method: 'item/completed', params: { item: { id, type: 'agentMessage', text } } } : null;
  }
  if (event.type === 'tool/call') {
    let args: unknown = data.arguments;
    try { args = JSON.parse(String(data.arguments || '{}')); } catch { /* preserve provider data */ }
    return { method: 'item/started', params: { item: { id: data.callId, type: 'mcpToolCall', tool: data.name, arguments: args } } };
  }
  if (event.type === 'tool/result' && event.surfaceOp !== 'replace') {
    const message = record(data.message);
    return { method: 'item/completed', params: { item: { id: message.toolCallId, type: 'mcpToolCall', result: textBlocks(message.content),
      status: message.isError === true ? 'failed' : 'completed' } } };
  }
  if (event.type === 'compaction/start' || event.type === 'compaction/end') return {
    method: event.type === 'compaction/start' ? 'item/started' : 'item/completed',
    params: { item: { id: data.compactionId, type: 'contextCompaction', status: data.error ? 'failed' : 'completed' } },
  };
  if (event.type === 'turn/end') return { method: 'turn/completed', params: { turn: { id: `dsh-turn-${data.turn}`, status: record(data.reason).kind } } };
  return null;
}
export function dshReasoningEvent(event: NativeEvent): Row | null {
  if (event.type !== 'assistant/message' || event.surfaceOp === 'replace') return null;
  const blocks = record(event.data.message).content;
  const text = (Array.isArray(blocks) ? blocks : []).map(record).filter(block => block.type === 'reasoning').map(block => String(block.text ?? '')).join('');
  return text ? { method: 'item/completed', params: { item: { id: `dsh-reasoning:${event.seq}`, type: 'reasoning', text } } } : null;
}
export function isHumanDshMessage(event: NativeEvent): boolean {
  return event.type === 'user/message' && event.surfaceOp !== 'replace' && record(record(event.data).source).kind === 'user';
}
export function historyFromDsh(events: NativeEvent[], chatId: string, taskId: string, sessionId: string, receipts: Row[] = []) {
  const ids = new Map(receipts.filter((row) => typeof row.nativeMessageId === 'string').map((row) => [String(row.nativeMessageId), row]));
  for (const event of events) {
    const mapping = record(event.data);
    if (event.type === 'plugin:weacon/message-attribution' && event.ignorable === true
      && typeof mapping.nativeMessageId === 'string' && typeof mapping.messageId === 'string') ids.set(mapping.nativeMessageId, { ...ids.get(mapping.nativeMessageId), ...mapping });
  }
  return { events: events.flatMap((event): Row[] => {
    const base = { chatId, taskId, sessionId, native: true, seq: event.seq };
    const entry = { action_id: `native-dsh:${sessionId}`, created_at: typeof event.time === 'number' ? new Date(event.time).toISOString() : undefined };
    if (isHumanDshMessage(event)) {
      const receipt = ids.get(String(event.data.id));
      return [{ ...entry, type: 'started', payload: { ...base, text: textBlocks(event.data.content), nativeMessageId: event.data.id,
        messageId: receipt?.messageId, resources: receipt?.resources ?? [] } }];
    }
    const converted = dshPlatformEvent(event);
    const reasoning = dshReasoningEvent(event);
    return [reasoning, converted].flatMap(item => item ? [{ ...entry, type: 'progress', payload: { ...base, event: item } }] : []);
  }) };
}
