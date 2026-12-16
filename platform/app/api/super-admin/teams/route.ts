import { NextResponse } from 'next/server';
import { createAdminTeam } from '@/module/super-admin';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    await requireSuperAdmin();
    const body = (await request.json()) as Record<string, unknown>;
    const detail = await createAdminTeam({
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' || body.description === null ? body.description : undefined,
      ownerUserId: typeof body.ownerUserId === 'string' ? body.ownerUserId : '',
    });
    return NextResponse.json({ ok: true, detail }, { status: 201 });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
