import { rejectWebhook } from '@/module/webhooks/authorize';
import { NextResponse } from 'next/server';
import { recordWebhookAudit } from '@/module/webhooks/audit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_WEBHOOK_BYTES = 1024 * 1024;

type JsonObject = Record<string, unknown>;

function objectValue(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function eventSummary(payload: JsonObject) {
  const data = objectValue(payload.data);
  const transition = objectValue(data?.transition_info);
  const workItems = Array.isArray(data?.work_item_info) ? data.work_item_info : [];

  return {
    logId: stringValue(payload.log_id),
    sourcePluginId: stringValue(payload.source_plugin_id),
    eventType: typeof data?.event_type === 'number' ? data.event_type : undefined,
    idempotentKey: stringValue(data?.idempotent_key),
    projectKey: stringValue(data?.project_key),
    flowType: typeof data?.flow_type === 'number' ? data.flow_type : undefined,
    transitionId: typeof transition?.transition_id === 'number' ? transition.transition_id : undefined,
    workItemCount: workItems.length,
  };
}

// Phase 1 is intentionally observation-only: accept the raw Meego event,
// capture its real payload shape in the asynchronous audit log, and acknowledge quickly.
// Signature verification and business processing are added after the callback
// token and representative production payloads are available.
export async function POST(req: Request) {
  const denied = rejectWebhook(req, process.env.WEACON_MEEGO_WEBHOOK_SECRET || '');
  if (denied) return denied;
  const startedAt = Date.now();
  const respond = (body: unknown, status = 200, requestBody?: unknown, error?: unknown) => {
    void recordWebhookAudit('meego-webhook', req, startedAt, { status, responseBody: body, requestBody, error });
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

  let payload: JsonObject;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    const object = objectValue(parsed);
    if (!object) throw new Error('payload must be an object');
    payload = object;
  } catch (error) {
    return respond({ ok: false, error: 'Invalid JSON object' }, 400, rawBody, error);
  }

  const receivedAt = new Date().toISOString();
  const summary = eventSummary(payload);
  return respond({ ok: true, receivedAt, ...summary }, 200, payload);
}
