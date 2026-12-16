import { NextResponse } from 'next/server';
import { getAdminTeamDetail, removeAdminTeamMember, setAdminTeamMemberRole } from '@/module/super-admin';
import { parsePositiveId, requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { SuperAdminError } from '@/module/super-admin/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string; userId: string }> };

function teamIdFrom(params: Awaited<Context['params']>): number {
  const teamId = parsePositiveId(params.teamId);
  if (!teamId) throw new SuperAdminError('团队 ID 非法', 400, 'INVALID_TEAM_ID');
  return teamId;
}

export async function PUT(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  try {
    await requireSuperAdmin();
    const teamId = teamIdFrom(params);
    const body = (await request.json()) as { role?: unknown };
    await setAdminTeamMemberRole(teamId, params.userId, typeof body.role === 'string' ? body.role : '');
    return NextResponse.json({ ok: true, detail: await getAdminTeamDetail(teamId) });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  try {
    await requireSuperAdmin();
    const teamId = teamIdFrom(params);
    await removeAdminTeamMember(teamId, params.userId);
    return NextResponse.json({ ok: true, detail: await getAdminTeamDetail(teamId) });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
