import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { ChatTreeDeletionError, previewChatTreeDeletion } from '@/module/tasks/chat-tree-deletion';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token ? parseSession(token) : null;
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    return NextResponse.json({ ok: true, ...await previewChatTreeDeletion(actor.ssoId, params.chatId) });
  } catch (error) {
    const status = error instanceof ChatTreeDeletionError ? error.status : 502;
    const message = error instanceof ChatTreeDeletionError ? error.message : '删除范围读取失败，请重试';
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
