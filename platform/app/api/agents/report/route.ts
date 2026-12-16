import { NextResponse } from 'next/server';
import { upsertAgent } from '@/module/agents/registry';
import { resolveOwnerForReport } from '@/module/devbox/keys';
import { analyticsEventId, recordAnalyticsBestEffort } from '@/module/analytics/events';
import { startScheduledTaskRuntime } from '@/module/scheduled-tasks/runtime';
import { resumeAgentRestarts } from '@/module/agents/restart';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

startScheduledTaskRuntime();

// POST /api/agents/report — a weacon-agent instance reports itself on startup.
// Body: { agentId, ip, port, hostname?, version?, auth }
//
// `auth` is the one-time binding key the user pasted into
// `weacon-cli start -b <url> --auth <key>`. It's REQUIRED: the report only
// registers/updates the agent once the key resolves to an owner (fresh key →
// consumed + bound; same machine re-reporting with its consumed key → idempotent
// pass-through). A missing/expired/foreign key → 401 and nothing is written, so
// an unauthenticated `weacon-agent start` can no longer register.
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      agentId?: string;
      ip?: string;
      port?: number;
      hostname?: string;
      version?: string;
      instanceId?: string;
      instanceStartedAt?: string;
      activeChatIds?: string[];
      auth?: string;
      deviceType?: string;
      protocolVersion?: number;
    };
    const port = typeof body.port === 'number' ? body.port : Number.NaN;
    if (!body.agentId || !body.ip || !Number.isInteger(port) || port < 1 || port > 65535) {
      return NextResponse.json({ ok: false, error: 'missing agentId/ip or invalid port' }, { status: 400 });
    }

    if (body.activeChatIds !== undefined && (!Array.isArray(body.activeChatIds)
      || !body.activeChatIds.every((chatId) => typeof chatId === 'string' && chatId.trim().length > 0))) {
      return NextResponse.json({ ok: false, error: 'invalid activeChatIds snapshot' }, { status: 400 });
    }

    const auth = typeof body.auth === 'string' ? body.auth.trim() : '';
    const deviceType = body.deviceType === 'local' ? 'local' : 'devbox';
    const resolved = await resolveOwnerForReport(auth, body.agentId, deviceType);
    if (!resolved.ok || !resolved.ownerSsoId) {
      if (resolved.bindingId) await recordAnalyticsBestEffort({
        eventId: analyticsEventId('devbox_bind_failed', resolved.bindingId), eventName: 'devbox_bind_failed', eventSource: 'server',
        actorSsoId: resolved.ownerSsoId, correlationId: resolved.bindingId, entityType: 'agent', entityId: body.agentId,
        result: 'failure', errorCode: 'devbox_auth_rejected', properties: { device_type: deviceType, failure_stage: resolved.reason ?? 'authorization' },
      });
      return NextResponse.json(
        { ok: false, error: resolved.reason ?? 'unauthorized' },
        { status: 401 },
      );
    }

    await upsertAgent({
      agentId: body.agentId,
      ip: body.ip,
      port,
      hostname: body.hostname,
      version: body.version,
      instanceId: body.instanceId,
      instanceStartedAt: body.instanceStartedAt,
      activeChatIds: body.activeChatIds,
      ownerSsoId: resolved.ownerSsoId,
      deviceType,
      protocolVersion: Number.isInteger(body.protocolVersion) ? body.protocolVersion : 1,
    });
    resumeAgentRestarts(body.agentId);
    if (resolved.newlyBound && resolved.bindingId) await recordAnalyticsBestEffort({
      eventId: analyticsEventId('devbox_bound', resolved.bindingId), eventName: 'devbox_bound', eventSource: 'server',
      actorSsoId: resolved.ownerSsoId, correlationId: resolved.bindingId, entityType: 'agent', entityId: body.agentId,
      result: 'success', durationMs: resolved.durationMs, properties: { agent_id: body.agentId, device_type: deviceType },
    });
    return NextResponse.json({
      ok: true,
      agentId: body.agentId,
      port,
      instanceId: body.instanceId ?? null,
      actionAuthRequired: true,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
