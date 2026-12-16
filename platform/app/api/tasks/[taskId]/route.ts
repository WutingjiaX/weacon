import { TaskDesktopTerminalOccupiedError } from '@/module/desktop/workspace-guard';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import {
  markTaskDeleting,
  restoreTaskAfterDeleteDispatchFailure,
  setTaskPinned,
  updateTaskName,
  updateTaskRequirement,
  getTaskForViewer,
} from '@/module/tasks/registry';
import { getTaskForManager } from '@/module/tasks/access';
import { resolveRequirementForTask } from '@/module/teams';
import { TeamError } from '@/module/teams/errors';
import { teamActorIds, teamErrorResponse } from '@/module/teams/http';
import { dispatchAction } from '@/module/agents/registry';
import { DevboxAccessError, DevboxSharingError, requireDevboxUse } from '@/module/agents/access';
import { enqueueTaskArchiveJob } from '@/module/task-archive/registry';
import { startTaskArchiveRuntime } from '@/module/task-archive/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

// GET /api/tasks/[taskId] — one task, with the same DevBox access boundary as its list.
export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    await requireDevboxUse(task.agent_id, identity);
    return NextResponse.json({ ok: true, task });
  } catch (err) {
    if (err instanceof DevboxAccessError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    if (err instanceof DevboxSharingError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

// PATCH /api/tasks/[taskId] — update editable task fields (owner-scoped).
export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json().catch(() => ({}));
    let ok = false;
    let response: { ok: true; name?: string; requirementId?: number | null; pinned?: boolean } = { ok: true };
    if (typeof body.archived === 'boolean') {
      const task = await getTaskForManager(identity, params.taskId);
      if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
      if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
      if (!body.archived) {
        return NextResponse.json({ ok: false, error: '释放 worktree 后的归档任务不支持恢复' }, { status: 409 });
      }
      const jobId = await enqueueTaskArchiveJob(task.owner_sso_id, [task.task_id]);
      startTaskArchiveRuntime();
      return NextResponse.json(
        { ok: true, accepted: true, jobId },
        { status: 202 },
      );
    } else if (typeof body.pinned === 'boolean') {
      const task = await getTaskForManager(identity, params.taskId);
      if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
      ok = await setTaskPinned(task.owner_sso_id, params.taskId, body.pinned);
      response = { ok: true, pinned: body.pinned };
    } else if (Object.prototype.hasOwnProperty.call(body, 'requirementId')) {
      const task = await getTaskForManager(identity, params.taskId);
      if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
      if (task.workspace_kind !== 'task') {
        return NextResponse.json({ ok: false, error: '仅普通任务支持换绑需求' }, { status: 409 });
      }
      if (body.requirementId === null) {
        ok = await updateTaskRequirement(task.owner_sso_id, params.taskId, null);
        response = { ok: true, requirementId: null };
      } else {
        const requirementId = Number(body.requirementId);
        const teamId = Number(body.teamId);
        if (!Number.isSafeInteger(requirementId) || requirementId <= 0) {
          return NextResponse.json({ ok: false, error: '请选择有效需求' }, { status: 400 });
        }
        if (!Number.isSafeInteger(teamId) || teamId <= 0) {
          return NextResponse.json({ ok: false, error: '请选择有效团队' }, { status: 400 });
        }
        const requirement = await resolveRequirementForTask(requirementId, teamActorIds(identity));
        if (requirement.team_id !== teamId) {
          return NextResponse.json({ ok: false, error: '需求与当前团队不匹配' }, { status: 400 });
        }
        ok = await updateTaskRequirement(task.owner_sso_id, params.taskId, requirementId);
        response = { ok: true, requirementId };
      }
    } else {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) return NextResponse.json({ ok: false, error: '任务名称不能为空' }, { status: 400 });
      if (name.length > 255) return NextResponse.json({ ok: false, error: '任务名称不能超过 255 个字符' }, { status: 400 });
      const task = await getTaskForManager(identity, params.taskId);
      if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
      ok = await updateTaskName(task.owner_sso_id, params.taskId, name);
      response = { ok: true, name };
    }
    if (!ok) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    return NextResponse.json(response);
  } catch (err) {
    if (err instanceof TaskDesktopTerminalOccupiedError) return NextResponse.json({ ok: false, error: err.message }, { status: 409 });
    if (err instanceof TeamError) return teamErrorResponse(err);
    if (err instanceof DevboxSharingError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

// DELETE /api/tasks/[taskId] — asynchronously remove the DevBox directory, then
// delete the task row from the durable callback and notify the owner.
export async function DELETE(_req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await getTaskForManager(identity, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    if (task.workspace_kind === 'local') {
      const hidden = await (await import('@/module/local-chats')).hideLocalTask(task.owner_sso_id, task.task_id);
      return NextResponse.json({ ok: hidden, hidden }, { status: hidden ? 200 : 404 });
    }
    const agent = await requireDevboxUse(task.agent_id, identity);
    await markTaskDeleting(task.owner_sso_id, task.task_id);
    const dispatch = await dispatchAction(agent.agent_id, {
      type: 'task-delete',
      payload: { taskId: task.task_id, name: task.name },
    });
    if (!dispatch.ok && dispatch.status !== 504) {
      await restoreTaskAfterDeleteDispatchFailure(task.owner_sso_id, task.task_id, task.status);
      return NextResponse.json({ ok: false, error: '删除任务派发失败' }, { status: dispatch.status || 502 });
    }
    return NextResponse.json(
      { ok: true, accepted: true, actionId: dispatch.actionId },
      { status: 202 },
    );
  } catch (err) {
    if (err instanceof TaskDesktopTerminalOccupiedError) return NextResponse.json({ ok: false, error: err.message }, { status: 409 });
    if (err instanceof DevboxSharingError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
