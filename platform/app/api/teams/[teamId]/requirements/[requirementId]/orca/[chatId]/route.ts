import { orcaHistory } from '@/module/orca/history';
import { orcaErrorResponse } from '@/module/orca/errors';
import { currentTeamIdentity, invalidTeamIdResponse, parseTeamId, teamActorIds, unauthorizedTeamResponse } from '@/module/teams/http';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ teamId: string; requirementId: string; chatId: string }> }) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const requirementId = parseTeamId(params.requirementId);
  if (!teamId || !requirementId) return invalidTeamIdResponse();
  try {
    const turns = await orcaHistory(teamId, requirementId, teamActorIds(identity), params.chatId);
    return Response.json({ ok: true, turns }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return orcaErrorResponse(error); }
}
