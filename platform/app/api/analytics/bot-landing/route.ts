import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { findBotPush, recordAnalyticsBestEffort } from '@/module/analytics/events';

export async function POST(request: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });

  const body = await request.json().catch(() => null) as {
    pushId?: unknown;
    taskId?: unknown;
    chatId?: unknown;
  } | null;
  const pushId = typeof body?.pushId === 'string' ? body.pushId.trim() : '';
  const taskId = typeof body?.taskId === 'string' ? body.taskId.trim() : '';
  const chatId = typeof body?.chatId === 'string' ? body.chatId.trim() : '';
  if (!/^[0-9a-f-]{36}$/i.test(pushId)) {
    return NextResponse.json({ ok: false, error: 'invalid pushId' }, { status: 400 });
  }
  const push = await findBotPush(pushId);
  if (
    !push
    || push.actor_sso_id !== identity.ssoId
    || push.task_id !== taskId
    || push.entity_id !== chatId
  ) {
    return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
  }
  await recordAnalyticsBestEffort({
    eventName: 'bot_landing_opened',
    eventSource: 'client',
    actorSsoId: identity.ssoId,
    pageName: 'tasks',
    entityType: push.entity_type,
    entityId: push.entity_id,
    correlationId: pushId,
    result: 'success',
    properties: {
      channel: 'lark',
      card_type: push.card_type,
      target_type: 'task_chat',
    },
  });
  return NextResponse.json({ ok: true });
}
