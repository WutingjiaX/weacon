import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getAgent } from '@/module/agents/registry';
import { getDeviceUpdate } from '@/module/agents/update';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const agent = await getAgent(params.id);
    if (!agent || agent.owner_sso_id !== identity.ssoId) return NextResponse.json({ ok: false, error: 'DevBox 不存在' }, { status: 404 });
    return NextResponse.json({ ok: true, update: await getDeviceUpdate(params.id, new URL(_req.url).searchParams.get('actionId') || undefined) });
  } catch (error) { return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 }); }
}
