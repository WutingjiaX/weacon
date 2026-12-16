import { TaskDesktopTerminalOccupiedError } from '@/module/desktop/workspace-guard';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { enqueueTaskArchiveJob } from '@/module/task-archive/registry';
import { startTaskArchiveRuntime } from '@/module/task-archive/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// POST /api/tasks/archive — asynchronously archive one or more tasks and release their worktrees.
export async function POST(req: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = (await req.json().catch(() => ({}))) as { taskIds?: unknown; archived?: unknown };
    const taskIds = Array.isArray(body.taskIds)
      ? [...new Set(body.taskIds.filter((value): value is string => typeof value === 'string' && value.length > 0))]
      : [];
    if (taskIds.length === 0 || taskIds.length > 100) {
      return NextResponse.json({ ok: false, error: 'taskIds 数量必须在 1 到 100 之间' }, { status: 400 });
    }
    if (body.archived !== true) {
      return NextResponse.json({ ok: false, error: '释放 worktree 后的归档任务不支持恢复' }, { status: 409 });
    }
    const jobId = await enqueueTaskArchiveJob(identity.ssoId, taskIds);
    startTaskArchiveRuntime();
    return NextResponse.json({ ok: true, accepted: true, jobId }, { status: 202 });
  } catch (error) {
    if (error instanceof TaskDesktopTerminalOccupiedError) return NextResponse.json({ ok: false, error: error.message }, { status: 409 });
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
