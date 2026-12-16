import { randomUUID } from 'node:crypto';
import { resolveOwnerForWsReport } from '@/module/devbox/keys';
import { resumeAgentRestarts } from '@/module/agents/restart';
import {
  connectWsAgent,
  disconnectWsAgent,
  heartbeatWsAgent,
  pullWsActions,
  recordWsActionEvent,
  recordWsCallbackEvent,
  registerWsAgent,
  reportWsAgent,
  WS_PROTOCOL_VERSION,
} from '@/module/agents/ws-channel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gatewayAuthorized(req: Request): boolean {
  const expected = process.env.WEACON_AGENT_WS_GATEWAY_SECRET?.trim()
    || process.env.WEACON_SESSION_SECRET?.trim();
  return Boolean(expected) && req.headers.get('authorization') === `Bearer ${expected}`;
}

export async function POST(req: Request) {
  if (!gatewayAuthorized(req)) return Response.json({ ok: false, error: 'unauthorized gateway' }, { status: 401 });
  const body = await req.json().catch(() => ({})) as Record<string, unknown>;
  const operation = String(body.operation ?? '');
  const agentId = typeof body.agentId === 'string' ? body.agentId : '';
  if (!agentId) return Response.json({ ok: false, error: 'agentId is required' }, { status: 400 });

  if (operation === 'authenticate') {
    const auth = typeof body.auth === 'string' ? body.auth : '';
    const instanceId = typeof body.instanceId === 'string' ? body.instanceId : '';
    if (!instanceId) return Response.json({ ok: false, error: 'instanceId is required' }, { status: 400 });
    const connectionId = randomUUID();
    const input = {
      agentId, instanceId,
      hostname: typeof body.hostname === 'string' ? body.hostname : undefined,
      version: typeof body.version === 'string' ? body.version : undefined,
      ip: typeof body.ip === 'string' ? body.ip : undefined,
    };
    const { registerDesktopWsLink, DesktopLinkError } = await import('@/module/devbox/desktop-link');
    try {
      if (!await registerDesktopWsLink(auth, input)) {
        const owner = await resolveOwnerForWsReport(auth, agentId);
        if (!owner.ok || !owner.ownerSsoId) {
          return Response.json({ ok: false, error: owner.reason ?? 'invalid agent credential' }, { status: 401 });
        }
        await registerWsAgent({ ...input, ownerSsoId: owner.ownerSsoId, deviceType: owner.deviceType });
      }
    } catch (error) {
      if (error instanceof DesktopLinkError) return Response.json({ ok: false, error: error.message }, { status: 401 });
      return Response.json({ ok: false, error: 'WS registration unavailable' }, { status: 503 });
    }
    await connectWsAgent({
      agentId,
      connectionId,
      instanceId,
      gatewayNodeId: typeof body.gatewayNodeId === 'string' ? body.gatewayNodeId : 'unknown',
    });
    resumeAgentRestarts(agentId);
    return Response.json({ ok: true, connectionId, protocolVersion: WS_PROTOCOL_VERSION });
  }

  const connectionId = typeof body.connectionId === 'string' ? body.connectionId : '';
  if (!connectionId) return Response.json({ ok: false, error: 'connectionId is required' }, { status: 400 });
  if (operation === 'report') {
    const snapshot = body.snapshot;
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      return Response.json({ ok: false, error: 'invalid WS runtime snapshot' }, { status: 400 });
    }
    try {
      const active = await reportWsAgent(agentId, connectionId, snapshot as Parameters<typeof reportWsAgent>[2]);
      return Response.json({ ok: active }, { status: active ? 200 : 409 });
    } catch (error) {
      if (error instanceof Error && error.message === 'invalid WS runtime snapshot') {
        return Response.json({ ok: false, error: error.message }, { status: 400 });
      }
      throw error;
    }
  }
  if (operation === 'pull') {
    return Response.json({ ok: true, actions: await pullWsActions(agentId, connectionId) });
  }
  if (operation === 'heartbeat') {
    const active = await heartbeatWsAgent(agentId, connectionId);
    if (active) resumeAgentRestarts(agentId);
    return Response.json({ ok: active }, { status: active ? 200 : 409 });
  }
  if (operation === 'event') {
    const actionId = typeof body.actionId === 'string' ? body.actionId : '';
    const deliverySeq = Number(body.deliverySeq);
    const type = body.type;
    if (!actionId || !Number.isSafeInteger(deliverySeq) || !['accepted', 'running', 'result'].includes(String(type))) {
      return Response.json({ ok: false, error: 'invalid action event' }, { status: 400 });
    }
    const updated = await recordWsActionEvent({
      agentId,
      connectionId,
      actionId,
      deliverySeq,
      type: type as 'accepted' | 'running' | 'result',
      status: typeof body.status === 'number' ? body.status : undefined,
      body: body.body,
    });
    return Response.json({ ok: updated }, { status: updated ? 200 : 409 });
  }
  if (operation === 'callback-recorded') {
    const eventId = typeof body.eventId === 'string' ? body.eventId : '';
    const eventType = typeof body.eventType === 'string' ? body.eventType : '';
    if (!eventId || !eventType) return Response.json({ ok: false, error: 'invalid callback event' }, { status: 400 });
    await recordWsCallbackEvent({
      eventId,
      agentId,
      actionId: typeof body.actionId === 'string' ? body.actionId : undefined,
      eventType,
      payload: body.payload,
    });
    return Response.json({ ok: true });
  }
  if (operation === 'disconnect') {
    await disconnectWsAgent(agentId, connectionId, typeof body.reason === 'string' ? body.reason : undefined);
    return Response.json({ ok: true });
  }
  return Response.json({ ok: false, error: 'unknown operation' }, { status: 400 });
}
