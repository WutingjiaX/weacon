import type { ChatSettings, TaskRepoSpec } from './registry';

// Task creation persists targetPath as "./repo", while chat cwd may already
// include "repo/". Compare equivalent spellings before adding the repo prefix.
function normalizeCwdPath(value: string): string {
	return value.trim().replace(/^(?:\.\/)+/, '').replace(/\/+$/, '') || '.';
}

/** Resolve the persisted chat cwd relative to the task worktree root. */
export function resolveChatResourceCwd(repos: TaskRepoSpec[], settings: ChatSettings | null): string {
	const cwdPath = normalizeCwdPath(String(settings?.cwdPath ?? '.'));
	const selectedRepo = settings?.cwdRepo
		? repos.find((repo) => repo.name === settings.cwdRepo)
		: repos.length === 1 ? repos[0] : undefined;
	const repoPath = selectedRepo ? normalizeCwdPath(String(selectedRepo.targetPath ?? selectedRepo.name)) : '';
	if (!repoPath || repoPath === '.') return cwdPath;
	if (cwdPath === '.' || cwdPath === repoPath) return repoPath;
	if (cwdPath.startsWith(`${repoPath}/`)) return cwdPath;
	return `${repoPath}/${cwdPath}`;
}

/** Preserve the absolutePath field consumed by Agents from before relative-path support. */
export function chatResourceImportPathPayload(imagePath: string): { imagePath: string; absolutePath?: string } {
	return /^\/(?!\/)|^[A-Za-z]:\\/.test(imagePath) ? { imagePath, absolutePath: imagePath } : { imagePath };
}
