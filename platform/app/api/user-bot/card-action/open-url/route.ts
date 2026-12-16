import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { resolveUserBotCardActionUrl } from '@/module/user-bot-gateway/card-action-links';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = parseSession((await cookies()).get(SESSION_COOKIE_NAME)?.value ?? '');
  if (!session) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const target = await resolveUserBotCardActionUrl(new URL(request.url).searchParams.get('t') ?? '', session.ssoId);
  if (!target) return NextResponse.json({ ok: false, error: '无权打开该链接或链接已失效' }, { status: 403 });
  return NextResponse.redirect(target, 302);
}
