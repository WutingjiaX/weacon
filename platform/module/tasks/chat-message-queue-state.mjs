/**
 * A user stop is cancellation, not a retryable queue failure. The composer
 * restores the interrupted prompt, while the durable FIFO advances to the
 * next queued item.
 * Model failures retain their outcome for receipts; completed_at separates
 * those consumed inputs from unsent failures in the pending FIFO.
 */
export function queueTerminalStatus({ succeeded, interrupted, origin }) {
	if (succeeded) return 'succeeded';
	if (interrupted || origin === 'user-bot') return 'cancelled';
	return 'failed';
}
