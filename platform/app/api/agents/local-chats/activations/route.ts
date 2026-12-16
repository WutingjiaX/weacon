import { NextResponse } from 'next/server';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import { operateLocalAgentActivation, parseLocalAgentActivation } from '@/module/local-chats/agent-activations';
import { authenticateLocalAgent, localChatHttpError, readBoundedBody } from '@/module/local-chats/http';
import { LocalChatError } from '@/module/local-chats/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const text = await readBoundedBody(request);
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new LocalChatError('无效的 JSON'); }
    const input = parseLocalAgentActivation(body);
    const identity = await authenticateLocalAgent(request, input.agentId);
    return NextResponse.json({ ok: true, ...await operateLocalAgentActivation(input, identity) },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return localChatHttpError(error instanceof UserAgentConfigError ? new LocalChatError(error.message, error.status, error.code) : error);
  }
}
