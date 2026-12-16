import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { markRead, markAllRead, markChatCompletionsRead, getNotificationSnapshot } from '@/module/notifications/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// POST /api/notifications/read — mark notifications read for the current user.
// Body: { ids?: number[], all?: boolean, chatId?: string, throughId?: number }.
// Returns the refreshed shared snapshot. Existing ids/all clients remain supported.
// Marking is always owner-scoped server-side, so no cross-user leakage.
export async function POST(req: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }
  try {
    const body = (await req.json().catch(() => ({}))) as {
      ids?: number[]; all?: boolean; chatId?: string; throughId?: number;
    } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: '请求参数非法' }, { status: 400 });
    }
    if (body.throughId !== undefined && (!Number.isSafeInteger(body.throughId) || body.throughId <= 0)) {
      return NextResponse.json({ ok: false, error: '通知截止 ID 非法' }, { status: 400 });
    }
    if (body.all) {
      await markAllRead(identity.ssoId, body.throughId);
    } else if (body.chatId !== undefined) {
      if (typeof body.chatId !== 'string' || !body.chatId.trim() || body.chatId.length > 64 || body.throughId === undefined) {
        return NextResponse.json({ ok: false, error: '对话或通知截止 ID 非法' }, { status: 400 });
      }
      await markChatCompletionsRead(identity.ssoId, body.chatId, body.throughId);
    } else if (Array.isArray(body.ids) && body.ids.length > 0) {
      await markRead(identity.ssoId, body.ids);
    }
    return NextResponse.json({ ok: true, ...await getNotificationSnapshot(identity.ssoId) });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
