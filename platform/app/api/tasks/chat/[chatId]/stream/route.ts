import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getChatForViewer } from '@/module/tasks/registry';
import { subscribeChat, type ChatBusEvent } from '@/module/tasks/bus';
import { attributeChatEvents, stripChatEventActors } from '@/module/tasks/chat-message-attributions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/tasks/chat/[chatId]/stream — Server-Sent Events stream of a chat's
// live claude output. This is the platform → browser half of the realtime link:
// the agent pushes per-event callbacks to /api/callback, which fans them onto an
// in-memory bus (module/tasks/bus.ts); here we subscribe the browser's
// EventSource to this chatId's channel and forward each event as an SSE message.
//
// Refresh/reconnect recovery comes from the DevBox native session JSONL.
// EventSource can't set headers but does send cookies, so we authenticate via
// the session cookie (this route is NOT in middleware's exempt list, but the
// browser is always logged in). Owner-scoped via the chat row.
export async function GET(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return new Response('event: error\ndata: {"error":"未登录"}\n\n', {
      status: 401,
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  const chat = await getChatForViewer(identity.ssoId, params.chatId);
  if (!chat) {
    return new Response('event: error\ndata: {"error":"chat not found"}\n\n', {
      status: 404,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const sent = new Set<string>();
      const send = (event: ChatBusEvent) => {
        const key = event.eventId ?? `${event.actionId ?? ''}:${String((event.payload as Record<string, unknown> | null)?.seq ?? '')}:${event.stage}`;
        if (sent.has(key)) return;
        sent.add(key);
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          /* controller already closed (client gone) */
        }
      };
      controller.enqueue(encoder.encode(': connected\n\n'));
      // Keep callback order while enriching only explicit user-message identities.
      let pending = Promise.resolve();
      unsubscribe = subscribeChat(params.chatId, (event) => {
        pending = pending.then(async () => {
          const [attributed] = await attributeChatEvents(params.chatId, [event], identity.ssoId);
          send(attributed);
        }).catch(() => send(stripChatEventActors([event])[0]));
      });
      // Heartbeat comment keeps proxies from idling the connection out.
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': ping\n\n'));
        } catch {
          /* closed */
        }
      }, 15_000);
    },
    cancel() {
      // Client disconnected (tab closed / navigated / EventSource.close()).
      if (unsubscribe) unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
    },
  });

  // Also unsubscribe if the request is aborted before cancel fires.
  req.signal.addEventListener('abort', () => {
    if (unsubscribe) unsubscribe();
    if (heartbeat) clearInterval(heartbeat);
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // Disable proxy buffering (nginx) so events flush immediately.
      'x-accel-buffering': 'no',
    },
  });
}
