import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { archiveLocalFolder } from '@/module/local-chats/folder-archive';
import { localChatHttpError } from '@/module/local-chats/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(_req: Request, { params: routeParams }: { params: Promise<{ folderId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const folder = await archiveLocalFolder(identity.ssoId, params.folderId);
    return NextResponse.json({ ok: true, ...folder });
  } catch (error) { return localChatHttpError(error); }
}
