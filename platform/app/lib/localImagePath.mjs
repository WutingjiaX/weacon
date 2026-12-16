import path from 'node:path';

export function allowedAbsoluteImageRoot(absolutePath, taskId, chatId = '', allowTemporary = true) {
	if (!path.isAbsolute(absolutePath) || /[\\\0]/.test(absolutePath)) return null;
	const normalized = path.resolve(absolutePath);
	const temporaryRoot = path.resolve('/tmp');
	if (allowTemporary && (normalized === temporaryRoot || normalized.startsWith(`${temporaryRoot}${path.sep}`))) return temporaryRoot;
	if (!/^[A-Za-z0-9_-]+$/.test(taskId)) return null;
	const marker = '/.weacon/';
	const markerIndex = normalized.indexOf(marker);
	if (markerIndex < 0) return null;
	const weaconPath = normalized.slice(markerIndex + marker.length);
	const roots = [
		`tasks/${taskId}/worktree`,
		`tasks/${taskId}/sessions/codex/generated_images`,
	];
	if (/^[A-Za-z0-9_-]+$/.test(chatId)) roots.push(`tmp/resource/${chatId}`);
	const root = roots.find((candidate) => weaconPath === candidate || weaconPath.startsWith(`${candidate}/`));
	// The Agent canonicalizes both paths and checks allowedRoot on every chunk,
	// including hosts where /home is a symlink to /workspace/home.
	return root ? `~/.weacon/${root}` : null;
}
