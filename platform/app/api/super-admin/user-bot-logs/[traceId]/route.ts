import { NextResponse } from 'next/server';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { ensureUserBotLogSchema } from '@/module/rds/schema';
import { getUserBotLog } from '@/module/user-bot-gateway/logs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, context: { params: Promise<{ traceId: string }> }) {
  try {
    await requireSuperAdmin();
    await ensureUserBotLogSchema();
    const events = await getUserBotLog(decodeURIComponent((await context.params).traceId));
    if (events.length === 0) return NextResponse.json({ ok: false, error: 'User Bot 日志不存在' }, { status: 404 });
    return NextResponse.json({ ok: true, events });
  } catch (error) { return superAdminErrorResponse(error); }
}
