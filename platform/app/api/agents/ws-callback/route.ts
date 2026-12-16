import { POST as ingestCallback } from '@/app/api/callback/route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gatewayAuthorized(req: Request): boolean {
  const expected = process.env.WEACON_AGENT_WS_GATEWAY_SECRET?.trim()
    || process.env.WEACON_SESSION_SECRET?.trim();
  return Boolean(expected) && req.headers.get('authorization') === `Bearer ${expected}`;
}

/** Isolated WS ingress; only the callback application service is shared. */
export async function POST(req: Request) {
  if (!gatewayAuthorized(req)) return Response.json({ ok: false, error: 'unauthorized gateway' }, { status: 401 });
  return ingestCallback(req);
}
