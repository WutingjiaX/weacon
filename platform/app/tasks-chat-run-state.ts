export type ChatRunState = 'idle' | 'running' | 'stale';

export interface ChatRunningRow {
	chat_id: string;
	running: boolean;
	run_state: ChatRunState;
	runtimeObservedOrder?: number;
}

let runtimeObservationOrder = 0;

/** Order observations when requests start, so slow responses cannot look newer. */
export function nextChatRuntimeObservation(): number {
	return ++runtimeObservationOrder;
}

export function selectChatRuntime<T extends { runtimeObservedOrder?: number }>(canonical: T | null | undefined, tree: T): T {
	const canonicalOrder = canonical?.runtimeObservedOrder ?? 0;
	// Zero means no authoritative runtime snapshot (for example an older API).
	return canonical && canonicalOrder > 0 && canonicalOrder >= (tree.runtimeObservedOrder ?? 0) ? canonical : tree;
}

interface LocalRunState {
	running: boolean;
	expiresAt: number;
	observationOrder: number;
}

// Agent reports and the task list both tick every five seconds. A local SSE or
// composer transition can therefore be followed by a poll carrying the
// previous lease snapshot. Keep the newer local state until the lease agrees,
// with a bounded fallback for dropped terminal events or failed heartbeats.
export const CHAT_RUN_STATE_SYNC_GRACE_MS = 15_000;

export class ChatRunStateArbiter {
	private readonly localStates = new Map<string, LocalRunState>();

	recordLocal(chatId: string, running: boolean, now = Date.now(), observationOrder = nextChatRuntimeObservation()): void {
		this.localStates.set(chatId, {
			running,
			expiresAt: now + CHAT_RUN_STATE_SYNC_GRACE_MS,
			observationOrder,
		});
	}

	reconcile<T extends ChatRunningRow>(rows: T[], now = Date.now()): T[] {
		return rows.map((row) => {
			const local = this.localStates.get(row.chat_id);
			if (!local) return row;

			const polledRunning = row.run_state !== 'idle';
			if (polledRunning === local.running || now >= local.expiresAt) {
				this.localStates.delete(row.chat_id);
				return row;
			}

			return {
				...row,
				running: local.running,
				run_state: local.running ? 'running' : 'idle',
				runtimeObservedOrder: local.observationOrder,
			};
		});
	}
}
