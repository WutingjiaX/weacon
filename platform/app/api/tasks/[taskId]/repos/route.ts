import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import { getTaskForViewer } from '@/module/tasks/registry';
import { DevboxAccessError, requireDevboxUse } from '@/module/agents/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

// Create one additional worktree. The registry is updated only by the
// terminal callback, after the filesystem operation has succeeded.
export async function POST(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
    await requireDevboxUse(task.agent_id, identity);
    if (task.worktree_status !== 'ready') {
      return NextResponse.json({ ok: false, error: 'task worktree 尚未就绪' }, { status: 409 });
    }
    if (!task.branch_name) {
      return NextResponse.json({ ok: false, error: 'task 工作分支未知，无法关联仓库' }, { status: 409 });
    }
    const body = (await req.json().catch(() => ({}))) as { name?: string; branch?: string };
    const name = String(body.name ?? '').trim();
    const branch = String(body.branch ?? '').trim();
    if (!name || !branch) {
      return NextResponse.json({ ok: false, error: '仓库和 base 分支不能为空' }, { status: 400 });
    }
    if (task.repos.some((repo) => repo.name === name)) {
      return NextResponse.json({ ok: false, error: '该仓库已关联到任务' }, { status: 409 });
    }
    const dispatch = await dispatchAction(task.agent_id, {
      type: 'task-add-repo',
      payload: { taskId: task.task_id, name, branch, branchName: task.branch_name },
    });
    return NextResponse.json({
      ok: dispatch.ok,
      actionId: dispatch.actionId,
      status: dispatch.status,
      body: dispatch.body,
    }, { status: dispatch.ok ? 200 : dispatch.status || 502 });
  } catch (error) {
    if (error instanceof DevboxAccessError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
