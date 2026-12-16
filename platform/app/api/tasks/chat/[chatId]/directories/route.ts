import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { queryAgentFiles, readAgentTextFile } from '@/module/agents/files';
import { querySharedChatFiles } from '@/module/tasks/shared-chat-file-candidates';
import { readWorktree } from '@/module/tasks/read-worktree';
import { DevboxAccessError } from '@/module/agents/access';
import { getInteractiveChatContext } from '@/module/tasks/claude';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DIRECTORY_LIMIT_PER_REPO = 200;
const DIRECTORY_DEPTH_PER_REPO = 4;

function normalizeRepoPath(value: unknown): string {
	const normalized = String(value ?? '')
		.trim()
		.replaceAll('\\', '/')
		.replace(/^\.\//, '')
		.replace(/\/+$/, '');
	if (!normalized || normalized.startsWith('/') || normalized.includes('\0')
		|| normalized.split('/').some((part) => !part || part === '.' || part === '..')) {
		throw new Error('任务仓库工作目录无效');
	}
	return normalized;
}

function repoBaseDirectories(repoPath: string): string[] {
	const parts = repoPath.split('/').filter(Boolean);
	return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
	const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
	const identity = token ? parseSession(token) : null;
	if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
	try {
		const { chat, task } = await getInteractiveChatContext(identity.ssoId, params.chatId);
		if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
		if (task.repos.length === 0) return NextResponse.json({ ok: true, directories: [] });
		const access = chat.viewer_access === 'owner' ? identity : chat.owner_sso_id;
		const worktree = `~/.weacon/tasks/${task.task_id}/worktree`;
		async function isMissing(directory: string): Promise<boolean> {
			if (chat.viewer_access === 'shared') {
				const query = new URLSearchParams({ operation: 'read', path: directory });
				const response = await readWorktree(task, new Request(`http://weacon.internal/?${query}`));
				const result = await response.json() as { kind?: string; exists?: boolean };
				return response.status === 404 && result.kind === 'missing' && result.exists === false;
			}
			const result = await readAgentTextFile(access, task.agent_id, `${worktree}/${directory}`, worktree);
			return result.kind === 'missing' && result.exists === false;
		}

		const repoResults = await Promise.all(task.repos.map(async (repo) => {
			const repoPath = normalizeRepoPath(repo.targetPath ?? repo.name);
			const pathPrefixes = repoBaseDirectories(repoPath);
			const baseDirectories = pathPrefixes.slice(0, DIRECTORY_LIMIT_PER_REPO);
			const nestedLimit = DIRECTORY_LIMIT_PER_REPO - baseDirectories.length;
			try {
				const query = {
					recursive: nestedLimit > 0,
					kinds: ['directory' as const],
					// The queried root is depth 0. Its ancestors also use slots
					// from the per-repo budget. Still check the root at zero slots.
					maxDepth: DIRECTORY_DEPTH_PER_REPO - 1,
					limit: Math.max(1, nestedLimit),
				};
				const result = chat.viewer_access === 'shared'
					? await querySharedChatFiles(task, { ...query, path: repoPath })
					: await queryAgentFiles(access, task.agent_id, {
						...query, rootId: 'weacon-home', includeHidden: false,
						path: `tasks/${task.task_id}/worktree/${repoPath}`,
					});
				const nestedDirectories = result.entries
					.map((entry) => entry.relativePath)
					.filter((entryPath) => entryPath.split('/').filter(Boolean).length <= DIRECTORY_DEPTH_PER_REPO)
					.slice(0, nestedLimit)
					.map((entryPath) => `${repoPath}/${entryPath}`);
				return {
					directories: [...baseDirectories, ...nestedDirectories],
					truncated: nestedLimit === 0 || result.truncated,
				};
			} catch (error) {
				if (!(error instanceof Error) || error instanceof DevboxAccessError
					|| !(error.message === '目录不存在' || /^(?:file-list: cannot read directory: )?ENOENT:/.test(error.message))) throw error;
				if (!await isMissing(repoPath)) throw error;

				// Ancestors are selectable too. Find the first missing prefix
				// without walking every ancestor of deeply nested repo targets.
				let first = 0;
				let last = pathPrefixes.length - 1;
				while (first < last) {
					const middle = Math.floor((first + last) / 2);
					if (await isMissing(pathPrefixes[middle])) last = middle;
					else first = middle + 1;
				}
				return { directories: [], truncated: false, missingDirectory: pathPrefixes[first] };
			}
		}));
		const directories = [...new Set(repoResults.flatMap((result) => result.directories))];
		const missingDirectories = [...new Set(repoResults.flatMap((result) => result.missingDirectory ? [result.missingDirectory] : []))];
		const topLevelRepoPaths = new Set(directories.map((directory) => directory.split('/')[0]));
		const [onlyTopLevelRepoPath] = topLevelRepoPaths.size === 1 ? topLevelRepoPaths : [];
		return NextResponse.json({
			ok: true,
			directories,
			...(missingDirectories.length ? { missingDirectories } : {}),
			defaultDirectory: onlyTopLevelRepoPath && directories.includes(onlyTopLevelRepoPath)
				? onlyTopLevelRepoPath
				: undefined,
			truncated: repoResults.some((result) => result.truncated),
		});
	} catch (err) {
		return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: err instanceof DevboxAccessError ? 403 : 502 });
	}
}
