import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { deleteChatResource, readChatResource } from '@/module/tasks/resources';
import { getChatForOperator, getChatForViewer } from '@/module/tasks/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string; resourceId: string }> }) {
  const params = await routeParams;
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const chat = await getChatForViewer(user.ssoId, params.chatId);
    if (!chat) return NextResponse.json({ ok: false, error: 'resource not found' }, { status: 404 });
    const { row, bytes } = await readChatResource(chat.owner_sso_id, params.chatId, params.resourceId);
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const inline = row.kind === 'image' || row.media_type === 'application/pdf' || row.media_type === 'text/plain' || row.media_type === 'application/json';
    return new NextResponse(body, {
      headers: {
        'content-type': row.media_type,
        'content-length': String(bytes.length),
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
        'cache-control': 'private, max-age=3600',
        etag: `"sha256-${row.sha256}"`,
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error }, { status: error === 'resource not found' ? 404 : 503 });
  }
}

export async function DELETE(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string; resourceId: string }> }) {
  const params = await routeParams;
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const chat = await getChatForOperator(user.ssoId, params.chatId, { allowSharedContinue: true });
    if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
    const deleted = await deleteChatResource(chat.owner_sso_id, params.chatId, params.resourceId);
    return NextResponse.json({ ok: true, resourceId: params.resourceId, deleted });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error }, { status: error === 'resource-in-use' ? 409 : 502 });
  }
}
