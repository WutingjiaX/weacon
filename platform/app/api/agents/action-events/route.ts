import { authenticateBoundAgent } from '@/module/devbox/keys';
import { recordReverseEvent } from '@/module/agents/reverse-channel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ?? '';
  const body = (await req.json().catch(() => ({}))) as {
    agentId?: string; actionId?: string; deliverySeq?: number; type?: string; status?: number; body?: unknown;
  };
  if (!body.agentId || !body.actionId || !Number.isSafeInteger(body.deliverySeq) || !['accepted', 'result'].includes(body.type ?? '')) {
    return Response.json({ ok: false, error: 'invalid action event' }, { status: 400 });
  }
  const auth = await authenticateBoundAgent(token, body.agentId, 'local');
  if (!auth.ok) return Response.json({ ok: false, error: auth.reason }, { status: 401 });
  const updated = await recordReverseEvent({
    agentId: body.agentId,
    actionId: body.actionId,
    deliverySeq: body.deliverySeq as number,
    type: body.type as 'accepted' | 'result',
    status: body.status,
    body: body.body,
  });
  return Response.json({ ok: updated }, { status: updated ? 200 : 404 });
}
