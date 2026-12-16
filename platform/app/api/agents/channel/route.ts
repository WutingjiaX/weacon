import { authenticateBoundAgent } from '@/module/devbox/keys';
import { markDelivered, pendingReverseActions, setReverseConnection } from '@/module/agents/reverse-channel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function bearer(req: Request): string {
  const value = req.headers.get('authorization') ?? '';
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}

export async function GET(req: Request) {
  const agentId = req.headers.get('x-weacon-agent-id')?.trim() ?? '';
  const auth = await authenticateBoundAgent(bearer(req), agentId, 'local');
  if (!auth.ok) return Response.json({ ok: false, error: auth.reason }, { status: 401 });

  const suppliedLastId = Number(req.headers.get('last-event-id') ?? '0');
  let cursor = Number.isSafeInteger(suppliedLastId) && suppliedLastId >= 0 ? suppliedLastId : 0;
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (value: string) => {
        if (!closed) controller.enqueue(encoder.encode(value));
      };
      await setReverseConnection(agentId, true);
      write(`event: ready\ndata: ${JSON.stringify({ ok: true, heartbeatIntervalMs: 15_000 })}\n\n`);
      let heartbeatAt = Date.now();
      let leaseAt = 0;
      const poll = async () => {
        if (closed || polling) return;
        polling = true;
        try {
          if (Date.now() - leaseAt >= 5_000) {
            await setReverseConnection(agentId, true);
            leaseAt = Date.now();
          }
          const actions = await pendingReverseActions(agentId, cursor);
          for (const action of actions) {
            const payload = typeof action.request_payload === 'string' ? JSON.parse(action.request_payload) : action.request_payload;
            write(`event: action\nid: ${action.delivery_seq}\ndata: ${JSON.stringify({ actionId: action.action_id, deliverySeq: action.delivery_seq, type: action.action_type, payload, expiresAt: action.expires_at })}\n\n`);
            await markDelivered(agentId, action.delivery_seq);
            cursor = action.delivery_seq;
          }
          if (Date.now() - heartbeatAt >= 15_000) {
            write(': heartbeat\n\n');
            heartbeatAt = Date.now();
          }
        } catch (error) {
          write(`event: error\ndata: ${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n\n`);
        } finally {
          polling = false;
        }
      };
      void poll();
      timer = setInterval(() => void poll(), 3_000);
    },
    async cancel() {
      closed = true;
      if (timer) clearInterval(timer);
      await setReverseConnection(agentId, false).catch(() => undefined);
    },
  });
  req.signal.addEventListener('abort', () => {
    closed = true;
    if (timer) clearInterval(timer);
    void setReverseConnection(agentId, false);
  }, { once: true });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
