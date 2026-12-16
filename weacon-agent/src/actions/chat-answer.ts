const MAX_CALLBACK_ANSWER_CHARS = 16_000;

function record(value: unknown): Record<string, unknown> {
  return value != null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function normalizedAnswer(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const answer = value.trim();
  return answer ? answer.slice(0, MAX_CALLBACK_ANSWER_CHARS) : null;
}

/** Extract the final user-visible answer from one Claude stream-json event. */
export function claudeFinalAnswer(event: unknown): string | null {
  const item = record(event);
  if (item.type === 'result' && item.is_error !== true) return normalizedAnswer(item.result);
  if (item.type !== 'assistant') return null;
  const content = Array.isArray(record(item.message).content) ? record(item.message).content as unknown[] : [];
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const part = record(content[index]);
    if (part.type === 'text') {
      const answer = normalizedAnswer(part.text);
      if (answer) return answer;
    }
  }
  return null;
}

/** Pi's settled boundary carries no answer; retain the last assistant message_end text. */
export function piFinalAnswer(event: unknown): string | null {
  const item = record(event);
  const message = record(item.message);
  if (item.type !== 'message_end' || message.role !== 'assistant') return null;
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return null;
  if (typeof message.content === 'string') return normalizedAnswer(message.content);
  if (!Array.isArray(message.content)) return null;
  return normalizedAnswer(message.content.map((part) => {
    const value = record(part);
    return value.type === 'text' && typeof value.text === 'string' ? value.text : '';
  }).join('\n'));
}

/** Extract the final user-visible answer from Codex app-server or exec JSONL. */
export function codexFinalAnswer(event: unknown): string | null {
  const item = record(event);
  const appServerItem = record(record(item.params).item);
  if (item.method === 'item/completed' && appServerItem.type === 'agentMessage') {
    return normalizedAnswer(appServerItem.text);
  }
  const execItem = record(item.item);
  if (item.type === 'item.completed' && execItem.type === 'agent_message') {
    return normalizedAnswer(execItem.text);
  }
  return null;
}
