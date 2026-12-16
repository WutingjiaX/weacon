import { rejectWebhook } from '@/module/webhooks/authorize';
import { NextResponse } from 'next/server';
import {
  BotNotifyWebhookError,
  sendBotNotifyWebhook,
} from '@/module/webhooks/bot-notify';
import { recordWebhookAudit } from '@/module/webhooks/audit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const MAX_WEBHOOK_BYTES = 64 * 1024;

export async function POST(req: Request) {
  const denied = rejectWebhook(req);
  if (denied) return denied;
  const startedAt = Date.now();
  const respond = (body: unknown, status = 200, requestBody?: unknown, error?: unknown) => {
    void recordWebhookAudit('bot-notify', req, startedAt, { status, responseBody: body, requestBody, error });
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
  let body: Record<string, unknown>;
  try {
    const value = JSON.parse(rawBody) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    body = value as Record<string, unknown>;
  } catch (error) {
    return respond({ ok: false, error: 'Invalid JSON object' }, 400, rawBody, error);
  }

  try {
    const result = await sendBotNotifyWebhook(body);
    return respond({ ok: true, ...result }, 200, body);
  } catch (error) {
    const status = error instanceof BotNotifyWebhookError ? error.status : 502;
    const message = error instanceof Error ? error.message : 'notification delivery failed';
    return respond({ ok: false, error: message }, status, body, error);
  }
}
