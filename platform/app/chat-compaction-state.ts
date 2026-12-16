export type CompactionStatus = 'running' | 'success' | 'error';

export function terminalChatActionStatuses(
	events: Array<{ actionId?: string; stage: string }>,
): Map<string, Exclude<CompactionStatus, 'running'>> {
	const statuses = new Map<string, Exclude<CompactionStatus, 'running'>>();
	for (const event of events) {
		if (!event.actionId) continue;
		if (event.stage === 'chat-done') statuses.set(event.actionId, 'success');
		if (event.stage === 'chat-failed') statuses.set(event.actionId, 'error');
	}
	return statuses;
}

export function compactionStatus(
	eventType: 'item.started' | 'item.completed' | 'item.updated',
	actionId: string | undefined,
	terminalActions: ReadonlyMap<string, Exclude<CompactionStatus, 'running'>>,
	nativeStatus?: string,
): CompactionStatus {
	if (nativeStatus === 'failed' || nativeStatus === 'error' || nativeStatus === 'interrupted'
		|| nativeStatus === 'cancelled' || nativeStatus === 'canceled') return 'error';
	if (eventType !== 'item.started') return 'success';
	return actionId ? terminalActions.get(actionId) ?? 'running' : 'running';
}
