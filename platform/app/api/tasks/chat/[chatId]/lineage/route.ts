import { NextResponse } from 'next/server';
import { ChatLineageUnavailableError, readChatLineage } from '@/module/tasks/chat-lineage';
import { currentTeamIdentity } from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function json(data: object, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

export async function GET(request: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return json({ ok: false, error: '未登录' }, 401);
  try {
    const v = new URL(request.url).searchParams.get('v');
    const version = v === '3' ? 3 : v === '2' ? 2 : 1;
    const lineage = await readChatLineage(identity, params.chatId, version);
    return lineage ? json(lineage) : json({ ok: false, error: '对话不存在' }, 404);
  } catch (error) {
    if (error instanceof ChatLineageUnavailableError) {
      return json({ ok: false, code: 'chat_lineage_unavailable', error: error.message }, 503);
    }
    console.error('[chat-lineage] failed to read topology', error);
    return json({ ok: false, error: '调用链加载失败' }, 500);
  }
}
