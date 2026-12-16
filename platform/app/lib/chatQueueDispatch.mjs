export const CHAT_QUEUE_DISPATCH_SENT = 'sent';
export const CHAT_QUEUE_DISPATCH_DEFERRED = 'deferred';
export const CHAT_QUEUE_DISPATCH_FAILED = 'failed';

/**
 * Ordinary follow-ups use the durable FIFO once a provider session exists.
 * Collaboration starts a different chat and cannot be represented by that
 * FIFO, so preserve its existing idle-only direct-dispatch behavior.
 */
export function chatDraftDisposition({ collaboration, sessionInitialized, running, queueLength }) {
  if (collaboration) return running || queueLength > 0 ? 'block-collaboration' : 'direct';
  return sessionInitialized || running || queueLength > 0 ? 'queue' : 'direct';
}

/**
 * The Platform run-state is heartbeat based and can briefly report idle while
 * the Agent still owns a turn. Treat that rejection as a queue back-pressure
 * signal, not as a user-visible send failure.
 */
export function isActiveTurnConflict(error) {
  const message = String(error ?? '').toLowerCase();
  return message.includes('already has an active turn')
    || message.includes('thread already has an active turn');
}

export function chatSendError(response) {
  const body = response?.body ?? response;
  return String(response?.error || body?.error || '').trim();
}
