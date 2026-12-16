import { NextResponse } from 'next/server';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import { bindLocalAgentConversation, parseLocalAgentBindingRequest } from '@/module/local-chats/agent-binding';
import { authenticateLocalAgent, localChatHttpError, readBoundedBody } from '@/module/local-chats/http';
import { LocalChatError } from '@/module/local-chats/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const raw = await readBoundedBody(request);
    let body: unknown;
    try { body = JSON.parse(raw); } catch { throw new LocalChatError('请求必须为有效 JSON'); }
    const input = parseLocalAgentBindingRequest(body);
    const identity = await authenticateLocalAgent(request, input.agentId);
    return NextResponse.json({ ok: true, ...await bindLocalAgentConversation(input, identity) });
  } catch (error) {
    return localChatHttpError(error instanceof UserAgentConfigError ? new LocalChatError(error.message, error.status, error.code) : error);
  }
}
