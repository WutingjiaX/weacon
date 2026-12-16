import { NextResponse } from 'next/server';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { ensureWebhookAuditSchema } from '@/module/rds/schema';
import { listWebhookLogs } from '@/module/webhooks/logs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function boundedInt(value: string | null, fallback: number, max: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
}

function optionalDate(value: string | null): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export async function GET(req: Request) {
  try {
    await requireSuperAdmin();
    await ensureWebhookAuditSchema();
    const query = new URL(req.url).searchParams;
    const outcomeValue = query.get('outcome');
    const outcome = outcomeValue === 'success' || outcomeValue === 'error' ? outcomeValue : undefined;
    const page = await listWebhookLogs({
      page: boundedInt(query.get('page'), 1, 1_000_000),
      pageSize: boundedInt(query.get('pageSize'), 20, 100),
      webhookName: query.get('webhookName')?.trim() || undefined,
      outcome,
      keyword: query.get('keyword')?.trim().slice(0, 200) || undefined,
      from: optionalDate(query.get('from')),
      to: optionalDate(query.get('to')),
    });
    return NextResponse.json({ ok: true, page });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
