import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { DigitalEmployeeInputError, revokeDigitalEmployee } from '@/module/auth/digital-employees';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(_req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const user = token ? parseSession(token) : null;
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    await revokeDigitalEmployee(user.ssoId, params.id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '删除失败' },
      { status: error instanceof DigitalEmployeeInputError ? 400 : 500 });
  }
}
