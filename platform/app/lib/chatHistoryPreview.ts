import type { ChatProvider } from '@/module/tasks/providers';

interface ChatHistoryPreviewResponse {
  completion?: { id: number; actionId: string; answer: string; startedAt?: string; completedAt?: string };
  events?: unknown[];
  historySource?: string;
  nativeHistoryUnavailable?: boolean;
}

export function chatHistoryPreviewUnavailable(body: ChatHistoryPreviewResponse, sessionId?: string | null): boolean {
  return body.historySource === 'callbacks' && !body.events?.length
    && (body.nativeHistoryUnavailable === true || Boolean(sessionId));
}

export function chatHistoryPreviewThroughId(
  body: ChatHistoryPreviewResponse,
  messages: ReadonlyArray<{ kind: string; text?: string; occurredAt?: string }>,
  events: ReadonlyArray<{ actionId?: string; stage: string }>,
  provider?: ChatProvider,
): number {
  const completion = body.completion;
  if (body.historySource !== 'devbox-session' || !completion || !Number.isSafeInteger(completion.id)
    || completion.id <= 0 || typeof completion.answer !== 'string') return 0;
  // Pi's terminal callback inserts line breaks between native text blocks.
  const normalize = (text: string) => provider === 'pi' ? text.trim().replace(/[\r\n]/g, '') : text.trim();
  const answer = normalize(completion.answer);
  if (!answer) return 0;
  // Providers that replay their Weacon action IDs can prove completion directly.
  // Other native histories synthesize IDs. Verify the text and the DevBox's turn
  // start so even an earlier verbatim reply cannot satisfy a new completion.
  const completedAction = events.some((event) => event.stage === 'chat-done' && event.actionId === completion.actionId);
  const startedAt = Date.parse(completion.startedAt ?? '');
  const completedAt = Date.parse(completion.completedAt ?? '');
  const visibleReply = messages.some((message) => {
    if (message.kind !== 'assistant' || !message.text) return false;
    const occurredAt = Date.parse(message.occurredAt ?? '');
    if (!completedAction && !(occurredAt >= startedAt && occurredAt <= completedAt)) return false;
    const text = message.text.trim();
    return normalize(text.slice(0, 16_000)) === answer
      || (provider === 'pi' && completion.answer.length === 16_000 && normalize(text).startsWith(answer));
  });
  return visibleReply ? completion.id : 0;
}
