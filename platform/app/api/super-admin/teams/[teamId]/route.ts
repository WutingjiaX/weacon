import { NextResponse } from 'next/server';
import { getAdminTeamDetail, updateAdminTeam } from '@/module/super-admin';
import { parsePositiveId, requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { SuperAdminError } from '@/module/super-admin/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string }> };

function teamIdFrom(params: Awaited<Context['params']>): number {
  const teamId = parsePositiveId(params.teamId);
  if (!teamId) throw new SuperAdminError('团队 ID 非法', 400, 'INVALID_TEAM_ID');
  return teamId;
}

export async function GET(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  try {
    await requireSuperAdmin();
    return NextResponse.json({ ok: true, detail: await getAdminTeamDetail(teamIdFrom(params)) });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  try {
    await requireSuperAdmin();
    const body = (await request.json()) as Record<string, unknown>;
    const patch: { name?: string; description?: string | null; archived?: boolean } = {};
    if (typeof body.name === 'string') patch.name = body.name;
    if (typeof body.description === 'string' || body.description === null) patch.description = body.description;
    if (typeof body.archived === 'boolean') patch.archived = body.archived;
    return NextResponse.json({ ok: true, detail: await updateAdminTeam(teamIdFrom(params), patch) });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
