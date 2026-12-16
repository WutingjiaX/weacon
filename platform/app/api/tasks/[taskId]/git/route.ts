import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { queryTaskGit, queryTaskGitCommits, queryTaskGitDiff, queryTaskGitRemoteStatus, queryTaskGitStatus } from '@/module/agents/git';
import { canUseDevbox } from '@/module/agents/access';
import { getTaskForViewer } from '@/module/tasks/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });

  try {
    const task = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
    if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
    const access = task.viewer_access === 'observer' && !(await canUseDevbox(task.agent_id, identity)) ? { taskViewer: identity } : identity;
    if (task.worktree_status !== 'ready' || task.status === 'deleting') {
      return NextResponse.json({ ok: false, error: '任务 worktree 尚未就绪' }, { status: 409 });
    }
    const url = new URL(req.url);
    const operation = url.searchParams.get('operation');
    if (operation === 'diff') {
      const repo = String(url.searchParams.get('repo') ?? '');
      const filePath = String(url.searchParams.get('path') ?? '');
      if (!task.repos.some((item) => item.name === repo)) {
        return NextResponse.json({ ok: false, error: '仓库不属于当前任务' }, { status: 400 });
      }
      const result = await queryTaskGitDiff(access, task.agent_id, task.task_id, repo, filePath);
      return NextResponse.json({ ok: true, ...result });
    }
    if (operation === 'commits') {
      const repo = String(url.searchParams.get('repo') ?? '');
      if (!task.repos.some((item) => item.name === repo)) {
        return NextResponse.json({ ok: false, error: '仓库不属于当前任务' }, { status: 400 });
      }
      const result = await queryTaskGitCommits(access, task.agent_id, task.task_id, repo, 10);
      return NextResponse.json({ ok: true, ...result });
    }
    const repoNames = task.repos.map((repo) => repo.name);
    if (repoNames.length === 0) {
      return NextResponse.json({ ok: true, repositories: [] });
    }
    const result = operation === 'status'
      ? await queryTaskGitStatus(access, task.agent_id, task.task_id, repoNames)
      : operation === 'remote-status'
        ? await queryTaskGitRemoteStatus(access, task.agent_id, task.task_id, repoNames)
      : await queryTaskGit(
        access,
        task.agent_id,
        task.task_id,
        repoNames,
        url.searchParams.get('refreshRemote') !== '0',
      );
    const workspacePaths = new Map(task.repos.map((repo) => [repo.name, repo.targetPath ?? repo.name]));
    const repositoryErrors = result.repositoryErrors?.map((repo) => ({
      ...repo,
      workspacePath: workspacePaths.get(repo.name) ?? repo.name,
    }));
    return NextResponse.json({
      ok: true,
      repositories: result.repositories.map((repo) => ({
        ...repo,
        workspacePath: workspacePaths.get(repo.name) ?? repo.name,
      })),
      ...(repositoryErrors?.length ? { repositoryErrors } : {}),
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}
