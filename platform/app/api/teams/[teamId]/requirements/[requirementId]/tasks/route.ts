import type { RequirementViewTask } from '@/module/teams/types';
import { NextResponse } from 'next/server';
import { listOrcaConversations } from '@/module/orca/history';
import { listRequirementTasks } from '@/module/teams';
import {
  currentTeamIdentity,
  invalidTeamIdResponse,
  parseTeamId,
  teamActorIds,
  teamErrorResponse,
  unauthorizedTeamResponse,
} from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string; requirementId: string }> };

export async function GET(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const requirementId = parseTeamId(params.requirementId);
  if (!teamId || !requirementId) return invalidTeamIdResponse();
  try {
    const actor = teamActorIds(identity);
    const tasks: RequirementViewTask[] = await listRequirementTasks(teamId, requirementId, actor);
    if (new URL(_request.url).searchParams.get('includeOrca') === '1') {
      tasks.push(...await listOrcaConversations(teamId, requirementId, actor));
    }
    return NextResponse.json({ ok: true, tasks });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
