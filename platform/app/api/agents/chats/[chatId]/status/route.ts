import { NextResponse } from 'next/server';
import { getAgent } from '@/module/agents/registry';
import { authenticateBoundAgent } from '@/module/devbox/keys';
import { isChatProvider } from '@/module/tasks/providers';
import { isChatStatus } from '@/module/tasks/chat-status';
import { ChatStatusError, updateChatStatusForAgent } from '@/module/tasks/chat-status-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const authorization = req.headers.get('authorization') ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim();
  if (!bearer) return NextResponse.json({ ok: false, error: 'missing agent credential' }, { status: 401 });
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  const agentId = typeof input.agentId === 'string' ? input.agentId : '';
  const taskId = typeof input.taskId === 'string' ? input.taskId : '';
  if (!agentId || !taskId || !params.chatId || !isChatProvider(input.provider) || !isChatStatus(input.status)) {
    return NextResponse.json({ ok: false, error: 'invalid chat status or context' }, { status: 400 });
  }
  try {
    const agent = await getAgent(agentId);
    if (!agent) return NextResponse.json({ ok: false, error: 'agent not found' }, { status: 404 });
    const auth = await authenticateBoundAgent(bearer, agentId, agent.device_type);
    if (!auth.ok || !auth.ownerSsoId || auth.ownerSsoId !== agent.owner_sso_id) {
      return NextResponse.json({ ok: false, error: 'invalid agent credential' }, { status: 401 });
    }
    const result = await updateChatStatusForAgent({ agentId, taskId, provider: input.provider, chatId: params.chatId, ownerSsoId: auth.ownerSsoId, status: input.status });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, {
      status: error instanceof ChatStatusError ? error.status : 500,
    });
  }
}
