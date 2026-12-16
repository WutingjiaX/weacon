import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { randomUUID } from 'node:crypto';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchWorktreeCreation } from '@/module/tasks/dispatch-worktree';
import {
  createTask,
  listTasks,
  type TaskRepoSpec,
} from '@/module/tasks/registry';
import { resolveRequirementForTask } from '@/module/teams';
import { TeamError } from '@/module/teams/errors';
import { teamActorIds } from '@/module/teams/http';
import { materializeTeamRepositoryConfigs } from '@/module/team-repositories';
import { analyticsEventId, recordAnalyticsBestEffort } from '@/module/analytics/events';
import { DevboxAccessError, requireDevboxUse, requireDevboxUses } from '@/module/agents/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

// GET /api/tasks[?agentId=|agentIds=a,b] — DevBox-scoped lists include every creator.
export async function GET(req: Request) {
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const searchParams = new URL(req.url).searchParams;
    const agentId = searchParams.get('agentId') || undefined;
    const archived = searchParams.get('archived') === 'true';
    if (searchParams.has('agentIds')) {
      const agentIds = [...new Set(searchParams.getAll('agentIds').flatMap((value) => value.split(',')).map((id) => id.trim()).filter(Boolean))];
      if (agentId || agentIds.length === 0) {
        return NextResponse.json({ ok: false, error: '请指定 agentId 或非空 agentIds' }, { status: 400 });
      }
      await requireDevboxUses(agentIds, identity);
      const tasks = await listTasks(identity.ssoId, agentIds, archived, true);
      return NextResponse.json({ ok: true, tasks });
    }
    let includeAllAgentOwners = false;
    if (agentId) {
      await requireDevboxUse(agentId, identity);
      includeAllAgentOwners = true;
    }
    const tasks = await listTasks(identity.ssoId, agentId, archived, includeAllAgentOwners);
    return NextResponse.json({ ok: true, tasks });
  } catch (err) {
    if (err instanceof DevboxAccessError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

// POST /api/tasks — create a task: persist it (status=creating), then dispatch
// the `task-create` action to its DevBox to build the task directories and any
// selected on-disk worktrees. The
// action is async (agent returns started immediately); the task's status flips
// to ready/failed when its terminal callback lands (see /api/callback).
// Body: { agentId, name, description?, featureId?, repos: [{name, branch,targetPath}] }
export async function POST(req: Request) {
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  let failureContext: { analyticsId: string; teamId: number | null; taskId?: string } | null = null;
  try {
    const body = (await req.json()) as {
      agentId?: string;
      name?: string;
      description?: string;
      featureId?: string;
      requirementId?: number;
      teamId?: number;
      repos?: Array<TaskRepoSpec & { gitPath?: string }>;
      analyticsId?: string;
    };
    const agentId = String(body.agentId ?? '').trim();
    const name = String(body.name ?? '').trim();
    const repos = Array.isArray(body.repos) ? body.repos : [];
    const analyticsId = typeof body.analyticsId === 'string' && /^[0-9a-f-]{36}$/i.test(body.analyticsId)
      ? body.analyticsId : randomUUID();
    // Raw teamId is browser input. Attach it only after team ACL/config
    // materialization below has succeeded.
    const analyticsBase = { actorSsoId: identity.ssoId, correlationId: analyticsId, teamId: null };
    failureContext = { analyticsId, teamId: analyticsBase.teamId };
    const fail = async (errorCode: string, failureStage: string) => recordAnalyticsBestEffort({
      eventId: analyticsEventId('task_create_failed', analyticsId), eventName: 'task_create_failed', eventSource: 'server',
      ...analyticsBase, result: 'failure', errorCode, properties: { failure_stage: failureStage },
    });
    if (!agentId) { await fail('invalid_agent', 'validation'); return NextResponse.json({ ok: false, error: 'missing agentId' }, { status: 400 }); }
    await requireDevboxUse(agentId, identity);
    if (!name) { await fail('invalid_name', 'validation'); return NextResponse.json({ ok: false, error: 'missing task name' }, { status: 400 }); }
    for (const r of repos) {
      if (!r?.name?.trim() || !r?.branch?.trim()) {
        await fail('invalid_repository', 'validation');
        return NextResponse.json({ ok: false, error: 'each repo needs a name and branch' }, { status: 400 });
      }
    }

    const taskId = randomUUID();
    const actionId = randomUUID();
    failureContext.taskId = taskId;
    const featureId = String(body.featureId ?? '').trim() || undefined;
    const rawRequirementId = Number(body.requirementId);
    const requirementId = Number.isSafeInteger(rawRequirementId) && rawRequirementId > 0 ? rawRequirementId : undefined;
    if (body.requirementId != null && !requirementId) {
      return NextResponse.json({ ok: false, error: 'invalid requirementId' }, { status: 400 });
    }
    const requirement = requirementId
      ? await resolveRequirementForTask(requirementId, teamActorIds(identity))
      : null;
    const cleanRepos: TaskRepoSpec[] = repos.map((r) => ({
      name: r.name.trim(),
      branch: r.branch.trim(),
      targetPath: r.targetPath?.trim() || `./${r.name.trim()}`,
    }));
    const rawTeamId = Number(body.teamId);
    const teamId = Number.isSafeInteger(rawTeamId) && rawTeamId > 0 ? rawTeamId : undefined;
    if (body.teamId != null && !teamId) {
      return NextResponse.json({ ok: false, error: 'invalid teamId' }, { status: 400 });
    }
    if (requirement && requirement.team_id !== teamId) {
      return NextResponse.json({ ok: false, error: '需求与当前团队不匹配' }, { status: 400 });
    }
    const managedConfigs = teamId
      ? await materializeTeamRepositoryConfigs(
          teamId,
          teamActorIds(identity),
          repos.map((repo) => ({
            name: repo.name.trim(),
            gitPath: typeof repo.gitPath === 'string' ? repo.gitPath.trim() : '',
          })),
        )
      : [];
    const hasAutomation = managedConfigs.some((config) => {
      const automationConfig = config.automationConfig as { automations?: unknown };
      return Array.isArray(automationConfig.automations) && automationConfig.automations.length > 0;
    });
    await createTask({
      taskId,
      ownerSsoId: identity.ssoId,
      agentId,
      name,
      description: String(body.description ?? '').trim() || undefined,
      featureId,
      repos: cleanRepos,
      requirementId,
      taskCreateActionId: actionId,
    });

    const dispatch = await dispatchWorktreeCreation({
      taskId, agentId, actionId, featureId, repos: cleanRepos, managedConfigs,
      analyticsId, actorSsoId: identity.ssoId, teamId, requirementId,
    });

    return NextResponse.json({
      ok: dispatch.ok,
      taskId,
      actionId: dispatch.actionId,
      status: dispatch.status,
      body: dispatch.body,
      hasAutomation,
    });
  } catch (err) {
    if (err instanceof DevboxAccessError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    if (failureContext) await recordAnalyticsBestEffort({
      eventId: analyticsEventId('task_create_failed', failureContext.analyticsId), eventName: 'task_create_failed', eventSource: 'server',
      actorSsoId: identity.ssoId, correlationId: failureContext.analyticsId, teamId: failureContext.teamId,
      entityType: failureContext.taskId ? 'task' : null, entityId: failureContext.taskId,
      result: 'failure', errorCode: err instanceof TeamError ? err.code.slice(0, 64) : 'task_create_exception',
      properties: { failure_stage: 'server' },
    });
    if (err instanceof TeamError) {
      return NextResponse.json({ ok: false, error: err.message, code: err.code }, { status: err.status });
    }
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
