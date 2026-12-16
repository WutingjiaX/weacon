import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { uploadChatResource } from '@/module/tasks/resources';
import { getChatForOperator } from '@/module/tasks/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const form = await req.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') return NextResponse.json({ ok: false, error: 'missing file' }, { status: 400 });
    const chat = await getChatForOperator(identity.ssoId, params.chatId, { allowSharedContinue: true });
    if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
    if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
    const resource = await uploadChatResource(chat.owner_sso_id, params.chatId, file);
    return NextResponse.json({ ok: true, resource });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const status = error === 'chat not found' ? 404 : /unsupported|between|at most/i.test(error) ? 400 : 502;
    return NextResponse.json({ ok: false, error }, { status });
  }
}
