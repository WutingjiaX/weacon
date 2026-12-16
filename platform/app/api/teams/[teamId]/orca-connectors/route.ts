import { orcaErrorResponse } from '@/module/orca/errors';
import { issueRegistration, listConnectors, removeConnector } from '@/module/orca/service';
import { currentTeamIdentity, invalidTeamIdResponse, parseTeamId, teamActorIds, unauthorizedTeamResponse } from '@/module/teams/http';

export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId((await params).teamId);
  if (!teamId) return invalidTeamIdResponse();
  const actor = teamActorIds(identity);
  const headers = { 'Cache-Control': 'no-store' };
  try {
    if (request.method === 'POST') {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
        return Response.json({ ok: false, error: '请使用 JSON 请求' }, { status: 415 });
      }
      return Response.json({ ok: true, registration: await issueRegistration(teamId, actor) }, { headers });
    }
    if (request.method === 'DELETE') {
      const id = new URL(request.url).searchParams.get('id') ?? '';
      await removeConnector(teamId, actor, id);
      return Response.json({ ok: true }, { headers });
    }
    return Response.json({ ok: true, connectors: await listConnectors(teamId, actor) }, { headers });
  } catch (error) {
    return orcaErrorResponse(error);
  }
}

export { handle as GET, handle as POST, handle as DELETE };
