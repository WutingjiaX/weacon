import { NextResponse } from 'next/server';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { getNotifyPermissions, updateNotifyPermissions } from '@/module/bot/notify-permissions';
import { TargetNotifyError } from '@/module/bot/notify-target';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET() {
  try { await requireSuperAdmin(); return NextResponse.json({ ok: true, permissions: await getNotifyPermissions() }); }
  catch (error) { return superAdminErrorResponse(error); }
}
export async function PUT(req: Request) {
  try {
    const actor = await requireSuperAdmin();
    const body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TargetNotifyError(400, 'INVALID_PERMISSION_USERS', '请求格式无效');
    return NextResponse.json({ ok: true, permissions: await updateNotifyPermissions(body.userIds, body.expectedVersion, actor.ssoId) });
  } catch (error) {
    if (error instanceof SyntaxError) return NextResponse.json({ ok: false, error: '无效 JSON' }, { status: 400 });
    if (error instanceof TargetNotifyError) return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
    return superAdminErrorResponse(error);
  }
}
