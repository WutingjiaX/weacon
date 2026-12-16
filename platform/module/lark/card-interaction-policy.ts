export type CardDispatchOutcome = 'accepted' | 'unknown' | 'rejected';

export function classifyCardDispatch(input: { ok: boolean; status: number; error?: unknown }): CardDispatchOutcome {
  if (input.ok) return 'accepted';
  if (input.status === 504) return 'unknown';
  if (input.status === 409 && typeof input.error === 'string' && input.error.includes('outcome is unknown')) {
    return 'unknown';
  }
  return 'rejected';
}

export function recoverCardInteractionLease(status: string): 'quote_queued' | 'queued' | 'dispatch_unknown' | 'dispatched' | null {
  if (status === 'quote_sending') return 'quote_queued';
  if (status === 'dispatching') return 'queued';
  if (status === 'checking_unknown' || status === 'quote_inflight') return 'dispatch_unknown';
  if (status === 'card_updating') return 'dispatched';
  return null;
}
