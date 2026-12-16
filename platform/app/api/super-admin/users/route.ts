import { NextResponse } from 'next/server';
import { createAdminUser } from '@/module/super-admin';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    await requireSuperAdmin();
    const body = (await request.json()) as Record<string, unknown>;
    const user = await createAdminUser({
      email: typeof body.email === 'string' ? body.email : '',
      name: typeof body.name === 'string' || body.name === null ? body.name : undefined,
      username: typeof body.username === 'string' || body.username === null ? body.username : undefined,
      avatar: typeof body.avatar === 'string' || body.avatar === null ? body.avatar : undefined,
    });
    return NextResponse.json({ ok: true, user }, { status: 201 });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
