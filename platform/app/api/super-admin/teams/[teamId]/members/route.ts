import { NextResponse } from 'next/server';
import { addAdminTeamMembers, getAdminTeamDetail } from '@/module/super-admin';
import { parsePositiveId, requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { SuperAdminError } from '@/module/super-admin/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params: routeParams }: { params: Promise<{ teamId: string }> }) {
  const params = await routeParams;
  try {
    await requireSuperAdmin();
    const teamId = parsePositiveId(params.teamId);
    if (!teamId) throw new SuperAdminError('团队 ID 非法', 400, 'INVALID_TEAM_ID');
    const body = (await request.json()) as { userIds?: unknown; role?: unknown };
    const userIds = Array.isArray(body.userIds)
      ? body.userIds.filter((value): value is string => typeof value === 'string')
      : [];
    await addAdminTeamMembers(teamId, userIds, typeof body.role === 'string' ? body.role : undefined);
    return NextResponse.json({ ok: true, detail: await getAdminTeamDetail(teamId) });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
