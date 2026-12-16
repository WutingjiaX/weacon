import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import { chatSettings } from '@/module/tasks/app-server';
import { getInteractiveChatContext } from '@/module/tasks/claude';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });

  try {
    const { chat, task } = await getInteractiveChatContext(identity.ssoId, params.chatId);
    if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
    if (chat.provider !== 'claude-code') {
      return NextResponse.json({ ok: false, error: 'Claude chat not found' }, { status: 404 });
    }
    if (!chat.session_id) {
      return NextResponse.json({ ok: true, refreshed: false, reason: 'uninitialized' });
    }
    const settings = chatSettings(chat.settings_json);
    const dispatch = await dispatchAction(task.agent_id, {
      type: 'task-chat-send',
      payload: {
        operation: 'context',
        taskId: task.task_id,
        chatId: chat.chat_id,
        sessionId: chat.session_id,
        cwdRepo: settings.cwdRepo,
        cwdPath: settings.cwdPath,
      },
    }, {
      // The Agent allows up to 45s for a large Claude session to load. Keep
      // the transport deadline slightly wider; this request stays optional
      // and a real chat turn aborts the in-flight context probe.
      timeoutMs: 50_000,
      // Context is optional metadata. It must never open the machine-wide
      // circuit breaker and block a real chat turn.
      affectsCircuitBreaker: false,
    });
    const body = (dispatch.body ?? {}) as {
      ok?: boolean;
      error?: string;
      result?: { refreshed?: boolean; reason?: string; context_window?: Record<string, unknown> };
    };
    if (!dispatch.ok || body.ok !== true) {
      return NextResponse.json({ ok: false, error: body.error ?? 'context refresh failed' }, { status: dispatch.status });
    }
    return NextResponse.json({ ok: true, sessionId: chat.session_id, ...body.result });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
