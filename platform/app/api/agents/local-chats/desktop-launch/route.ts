import { NextResponse } from 'next/server';
import { desktopLaunchFromAgent } from '@/module/desktop/launches';
import { authenticateLocalAgent, localChatHttpError, readBoundedBody } from '@/module/local-chats/http';
import { LocalChatError } from '@/module/local-chats/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    const input = JSON.parse(await readBoundedBody(req));
    if (!input || typeof input.agentId !== 'string') throw new LocalChatError('无效的设备启动请求');
    const agent = await authenticateLocalAgent(req, input.agentId);
    return NextResponse.json({ ok: true, ...await desktopLaunchFromAgent(agent, input) },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return localChatHttpError(error instanceof SyntaxError ? new LocalChatError('无效的设备启动请求') : error); }
}
