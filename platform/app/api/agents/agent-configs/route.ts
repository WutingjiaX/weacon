import { NextResponse } from 'next/server';
import { agentConfigCliIdentity } from '@/module/agent-configs/cli-identity';
import { agentConfigFailure, readAgentConfigBody } from '@/module/agent-configs/http';
import { operateAgentConfig } from '@/module/agent-configs/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]?.trim();
  if (!bearer) return NextResponse.json({ ok: false, error: '缺少开发机凭证', code: 'INVALID_AGENT' }, { status: 401 });
  try {
    const body = await readAgentConfigBody(request);
    const { actor, chatId } = await agentConfigCliIdentity(bearer, body);
    const { agentId: _agentId, sourceContext: _source, ...input } = body;
    return NextResponse.json(await operateAgentConfig(actor, input, chatId));
  } catch (error) { return agentConfigFailure(error); }
}
