import { NextResponse } from 'next/server';
import { getAdminOverview } from '@/module/super-admin';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await requireSuperAdmin();
    return NextResponse.json({ ok: true, overview: await getAdminOverview() });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
