import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getChatForViewer } from '@/module/tasks/registry';
import { ChatSharingError, updateChatSharing } from '@/module/tasks/chat-sharing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function context(chatId: string) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return null;
  return getChatForViewer(identity.ssoId, chatId);
}

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const chat = await context(params.chatId);
  if (!chat) return NextResponse.json({ ok: false, error: '未登录或对话不存在' }, { status: 401 });
  return NextResponse.json({ ok: true, allowSharedContinue: Boolean(chat.allow_shared_continue), canManage: chat.viewer_access === 'owner' });
}

export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  try {
    const chat = await context(params.chatId);
    if (!chat) return NextResponse.json({ ok: false, error: '未登录或对话不存在' }, { status: 401 });
    if (chat.viewer_access !== 'owner') return NextResponse.json({ ok: false, error: '仅 owner 可修改分享设置' }, { status: 403 });
    const body: unknown = await req.json();
    if (!body || typeof body !== 'object' || typeof (body as Record<string, unknown>).allowSharedContinue !== 'boolean') {
      return NextResponse.json({ ok: false, error: 'allowSharedContinue 必须是布尔值' }, { status: 400 });
    }
    const enabled = (body as { allowSharedContinue: boolean }).allowSharedContinue;
    await updateChatSharing(chat, enabled);
    return NextResponse.json({ ok: true, allowSharedContinue: enabled, canManage: true });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: error instanceof ChatSharingError ? error.status : 503 });
  }
}
