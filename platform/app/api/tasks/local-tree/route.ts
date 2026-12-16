import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { listLocalTree } from '@/module/local-chats/tree';
import { listLocalTreeLayer } from '@/module/local-chats/tree-layers';
import { LocalChatError } from '@/module/local-chats/protocol';
import { localChatHttpError } from '@/module/local-chats/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const params = new URL(req.url).searchParams;
    if (params.has('archived') && !['true', 'false'].includes(params.get('archived')!)) throw new LocalChatError('invalid archive filter');
    const input = { archived: params.get('archived') === 'true', agentId: params.get('agentId') || undefined,
      after: params.get('after') ?? undefined, limit: params.has('limit') ? Number(params.get('limit')) : undefined };
    const tree = params.has('level')
      ? await listLocalTreeLayer(identity.ssoId, { ...input, level: params.get('level')!,
        folderId: params.get('folderId') || undefined, taskId: params.get('taskId') || undefined })
      : await listLocalTree(identity.ssoId, input);
    return NextResponse.json({ ok: true, ...tree });
  } catch (error) { return localChatHttpError(error); }
}
