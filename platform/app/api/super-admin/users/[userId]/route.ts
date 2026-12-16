import { NextResponse } from 'next/server';
import { deleteAdminUser, getAdminUserStats, updateAdminUser } from '@/module/super-admin';
import { parsePositiveId, requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { SuperAdminError } from '@/module/super-admin/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ userId: string }> };

function userIdFrom(params: Awaited<Context['params']>): number {
  const userId = parsePositiveId(params.userId);
  if (!userId) throw new SuperAdminError('用户 ID 非法', 400, 'INVALID_USER_ID');
  return userId;
}

export async function GET(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  try {
    await requireSuperAdmin();
    return NextResponse.json({ ok: true, stats: await getAdminUserStats(userIdFrom(params)) });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  try {
    await requireSuperAdmin();
    const body = (await request.json()) as Record<string, unknown>;
    const patch: { name?: string | null; username?: string | null; avatar?: string | null } = {};
    if (typeof body.name === 'string' || body.name === null) patch.name = body.name;
    if (typeof body.username === 'string' || body.username === null) patch.username = body.username;
    if (typeof body.avatar === 'string' || body.avatar === null) patch.avatar = body.avatar;
    return NextResponse.json({ ok: true, user: await updateAdminUser(userIdFrom(params), patch) });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  try {
    const identity = await requireSuperAdmin();
    await deleteAdminUser(userIdFrom(params), [identity.ssoId, identity.email]);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
