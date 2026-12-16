import { NextResponse } from 'next/server';
import { agentConfigFailure } from '@/module/agent-configs/http';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import { getUserBySsoId } from '@/module/auth/users';
import { listLocalAgentConfigCandidates } from '@/module/local-chats/agent-configs';
import { authenticateLocalAgent, localChatHttpError, readBoundedBody } from '@/module/local-chats/http';
import { LocalChatError } from '@/module/local-chats/protocol';
import { requireAgentChatSchema, resolveAgentChatTarget, resolveAgentChatTargetMetadata } from '@/module/tasks/agent-chats';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export async function POST(request: Request) {
  try {
    const raw = await readBoundedBody(request);
    let input: unknown;
    try { input = JSON.parse(raw); } catch { throw new UserAgentConfigError('请求必须是有效 JSON object'); }
    if (!record(input) || !Object.keys(input).every((key) => ['agentId', 'operation', 'agentRef'].includes(key))
      || typeof input.agentId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.agentId)
      || (input.operation !== 'list' && input.operation !== 'get' && input.operation !== 'check')) {
      throw new UserAgentConfigError('无效的本地 Agent 配置请求');
    }
    const identity = await authenticateLocalAgent(request, input.agentId);
    const user = await getUserBySsoId(identity.ownerSsoId);
    if (!user) throw new LocalChatError('绑定用户不存在', 401, 'LOCAL_CHAT_UNAUTHORIZED');
    const actor = { ssoId: identity.ownerSsoId, email: user.email ?? '', username: user.username ?? '' };
    const response = { headers: { 'cache-control': 'no-store' } };
    if (input.operation === 'list') {
      if ('agentRef' in input) throw new UserAgentConfigError('查询 Agent 候选时不能指定 Agent');
      return NextResponse.json({ ok: true, agents: await listLocalAgentConfigCandidates(actor) }, response);
    }
    if (!record(input.agentRef) || !Object.keys(input.agentRef).every((key) => ['scope', 'agentId', 'teamId'].includes(key))) {
      throw new UserAgentConfigError('请指定要运行的 Agent 引用');
    }
    await requireAgentChatSchema();
    const agent = input.operation === 'check'
      ? await resolveAgentChatTargetMetadata(actor, input.agentRef, false)
      : await resolveAgentChatTarget(actor, input.agentRef, false);
    return NextResponse.json({ ok: true, agent }, response);
  } catch (error) {
    return error instanceof UserAgentConfigError ? agentConfigFailure(error) : localChatHttpError(error);
  }
}
