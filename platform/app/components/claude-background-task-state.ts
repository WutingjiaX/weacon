export interface ClaudeBackgroundTask {
	taskId: string;
	taskType?: string;
	description?: string;
}

const MAX_BACKGROUND_TASKS = 32;

function boundedText(value: unknown, maxLength: number): string {
	return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

export function normalizeClaudeBackgroundTasks(value: unknown): ClaudeBackgroundTask[] {
	if (!Array.isArray(value)) return [];
	const tasks: ClaudeBackgroundTask[] = [];
	const seen = new Set<string>();
	for (const raw of value) {
		if (tasks.length >= MAX_BACKGROUND_TASKS) break;
		if (!raw || typeof raw !== 'object') continue;
		const task = raw as Record<string, unknown>;
		const taskId = boundedText(task.taskId, 128);
		if (!taskId || seen.has(taskId)) continue;
		seen.add(taskId);
		const taskType = boundedText(task.taskType, 64);
		const description = boundedText(task.description, 300);
		tasks.push({
			taskId,
			...(taskType ? { taskType } : {}),
			...(description ? { description } : {}),
		});
	}
	return tasks;
}
