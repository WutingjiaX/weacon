import { NextResponse } from 'next/server';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { ensureUserBotLogSchema } from '@/module/rds/schema';
import { listUserBotLogs } from '@/module/user-bot-gateway/logs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function positiveInt(value: string | null, fallback: number, max: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
}

function date(value: string | null): Date | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export async function GET(req: Request) {
  try {
    await requireSuperAdmin();
    await ensureUserBotLogSchema();
    const query = new URL(req.url).searchParams;
    const page = await listUserBotLogs({
      page: positiveInt(query.get('page'), 1, 1_000_000),
      pageSize: positiveInt(query.get('pageSize'), 20, 100),
      result: query.get('result')?.trim() || undefined,
      chatType: query.get('chatType')?.trim() || undefined,
      keyword: query.get('keyword')?.trim().slice(0, 200) || undefined,
      from: date(query.get('from')), to: date(query.get('to')),
    });
    return NextResponse.json({ ok: true, page });
  } catch (error) { return superAdminErrorResponse(error); }
}
