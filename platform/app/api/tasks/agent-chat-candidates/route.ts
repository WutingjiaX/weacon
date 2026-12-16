import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { parseSession, SESSION_COOKIE_NAME } from '@/module/auth';
import { listAgentChatTargets } from '@/module/tasks/agent-chats';
import { UserAgentConfigError } from '@/module/agent-configs/files';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token && parseSession(token);
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    return NextResponse.json({ ok: true, ...await listAgentChatTargets(actor) });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '加载 Agent 失败' }, { status: error instanceof UserAgentConfigError ? error.status : 502 });
  }
}
