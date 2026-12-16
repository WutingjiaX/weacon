import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { listRunningSidebarChats, listRunningTasksForUpdate } from '@/module/tasks/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }

  try {
    if (new URL(request.url).searchParams.get('forUpdate') === '1') {
      return NextResponse.json({ ok: true, tasks: await listRunningTasksForUpdate(identity.ssoId) });
    }
    return NextResponse.json({
      ok: true,
      chats: await listRunningSidebarChats(identity.ssoId),
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
