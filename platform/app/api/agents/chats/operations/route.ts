import { NextResponse } from 'next/server';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import { getAgent } from '@/module/agents/registry';
import { getUserBySsoId } from '@/module/auth/users';
import { authenticateBoundAgent } from '@/module/devbox/keys';
import { ChatCliOperationError, executeChatCliOperation, validateChatCliInput } from '@/module/tasks/chat-cli-operations';
import { ChatOperationRequestConflict } from '@/module/tasks/chat-operation-requests';
import { ChatSessionTargetError } from '@/module/tasks/chat-session-target';
import { executeChatCreation, isChatCreationRequest, validateChatCreationRequest } from '@/module/tasks/chat-cli-creation';
import { executeChatDirectory, validateChatDirectoryRequest } from '@/module/tasks/chat-cli-directory';
import { TaskChatCreationError } from '@/module/tasks/create-task-chat';
import { DevboxAccessError, DevboxSharingError } from '@/module/agents/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]?.trim();
  if (!bearer) return NextResponse.json({ ok: false, error: 'missing agent credential' }, { status: 401 });
  try {
    const body = await request.json().catch(() => null);
    const plugin = body?.operation === 'agent-task-dispatch' ? await import('@/module/tasks/agent-task-dispatch') : undefined;
    const dispatch = plugin?.validateAgentTaskDispatchInput(body);
    const directory = body?.operation === 'directory' ? validateChatDirectoryRequest(body) : undefined;
    const creation = isChatCreationRequest(body) ? validateChatCreationRequest(body) : undefined;
    const input = dispatch ?? directory ?? creation ?? validateChatCliInput(body);
    const agent = await getAgent(input.agentId);
    if (!agent) return NextResponse.json({ ok: false, error: 'agent not found' }, { status: 404 });
    const auth = await authenticateBoundAgent(bearer, input.agentId, agent.device_type);
    if (!auth.ok || !auth.ownerSsoId || auth.ownerSsoId !== agent.owner_sso_id) {
      return NextResponse.json({ ok: false, error: 'invalid agent credential' }, { status: 401 });
    }
    const user = await getUserBySsoId(auth.ownerSsoId);
    if (!user) return NextResponse.json({ ok: false, error: 'bound user not found' }, { status: 401 });
    const identity = { ssoId: auth.ownerSsoId, username: user.username ?? '', email: user.email ?? '' };
    if (plugin && dispatch) {
      const response = await plugin.executeAgentTaskDispatch(dispatch, identity);
      return NextResponse.json(response.body, { status: response.statusCode });
    }
    const result = 'operation' in input && input.operation === 'directory' ? await executeChatDirectory(input.selector, identity)
      : 'chatId' in input || 'sessionId' in input
      ? await executeChatCliOperation(input, identity)
      : 'operation' in input ? await executeChatCreation(input, identity)
      : { statusCode: 400, body: { ok: false, error: 'invalid chat operation' } };
    return NextResponse.json(result.body, { status: result.statusCode });
  } catch (error) {
    const status = error instanceof ChatCliOperationError || error instanceof ChatOperationRequestConflict
      || error instanceof ChatSessionTargetError || error instanceof TaskChatCreationError
      || error instanceof DevboxAccessError || error instanceof DevboxSharingError || error instanceof UserAgentConfigError ? error.status : 500;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : 'chat operation failed',
      ...(error instanceof UserAgentConfigError ? { code: error.code } : {}) }, { status });
  }
}
