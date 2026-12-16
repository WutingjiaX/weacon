import { rejectWebhook } from '@/module/webhooks/authorize';
import { NextResponse } from 'next/server';
import { recordWebhookAudit } from '@/module/webhooks/audit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const MAX_WEBHOOK_BYTES = 64 * 1024;

export async function POST(req: Request) {
  const denied = rejectWebhook(req);
  if (denied) return denied;
  const startedAt = Date.now();
  const respond = (body: unknown, status = 200, requestBody?: unknown, error?: unknown) => {
    void recordWebhookAudit('resume-chat', req, startedAt, {
      status,
      responseBody: body,
      requestBody,
      error,
    });
    return NextResponse.json(body, { status });
  };

  const declaredLength = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_WEBHOOK_BYTES) {
    return respond({ ok: false, error: 'Payload too large' }, 413);
  }

  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch (error) {
    return respond({ ok: false, error: 'Unable to read request body' }, 400, undefined, error);
  }
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_WEBHOOK_BYTES) {
    return respond({ ok: false, error: 'Payload too large' }, 413, rawBody);
  }

  let payload: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // Return the invalid input below and retain it in the webhook audit log.
  }

  if (!payload) {
    return respond({ ok: false, error: 'Invalid JSON object' }, 400, rawBody);
  }

  return respond({ ok: true }, 200, payload);
}
