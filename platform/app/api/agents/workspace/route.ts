import { NextResponse } from 'next/server';
import { agentConfigCliIdentity } from '@/module/agent-configs/cli-identity';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import { DevboxAccessError } from '@/module/agents/access';
import { MeegoError } from '@/module/meego';
import { operateWorkspace } from '@/module/tasks/workspace-cli';
import { TeamError } from '@/module/teams/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]?.trim();
  if (!bearer) return NextResponse.json({ ok: false, error: '缺少开发机凭证' }, { status: 401 });
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: '请求格式无效' }, { status: 400 });
    }
    const { actor } = await agentConfigCliIdentity(bearer, body);
    const { agentId, sourceContext: _source, ...input } = body;
    const result = await operateWorkspace(actor, agentId, input);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof UserAgentConfigError || error instanceof TeamError || error instanceof MeegoError || error instanceof DevboxAccessError) {
      return NextResponse.json({ ok: false, error: error.message, code: 'code' in error ? error.code : 'DEVBOX_DENIED',
        ...(error instanceof TeamError && error.missingFields && { missingFields: error.missingFields }) },
        { status: error.status });
    }
    return NextResponse.json({ ok: false, status: 'unknown', error: '请求结果未知，请用原 requestId 重试' }, { status: 500 });
  }
}
