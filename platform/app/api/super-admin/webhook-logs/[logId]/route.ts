import { NextResponse } from 'next/server';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import { ensureWebhookAuditSchema } from '@/module/rds/schema';
import { getWebhookLog } from '@/module/webhooks/logs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, context: { params: Promise<{ logId: string }> }) {
  try {
    await requireSuperAdmin();
    await ensureWebhookAuditSchema();
    const id = Number((await context.params).logId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return NextResponse.json({ ok: false, error: '日志 ID 非法' }, { status: 400 });
    }
    const log = await getWebhookLog(id);
    if (!log) return NextResponse.json({ ok: false, error: 'Webhook 日志不存在' }, { status: 404 });
    return NextResponse.json({ ok: true, log });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
