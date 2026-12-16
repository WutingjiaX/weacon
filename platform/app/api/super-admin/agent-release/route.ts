import { NextResponse } from 'next/server';
import {
  getAgentRelease,
  listPublishedAgentVersions,
  updateAgentRelease,
} from '@/module/super-admin';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await requireSuperAdmin();
    const [release, versions] = await Promise.all([
      getAgentRelease(),
      listPublishedAgentVersions(),
    ]);
    return NextResponse.json({ ok: true, release, versions });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}

export async function PUT(req: Request) {
  try {
    const identity = await requireSuperAdmin();
    const body = (await req.json()) as { version?: string };
    return NextResponse.json({
      ok: true,
      release: await updateAgentRelease(String(body.version ?? ''), identity.ssoId),
    });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
