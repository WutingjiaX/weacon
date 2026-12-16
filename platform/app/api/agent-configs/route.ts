import { NextResponse } from 'next/server';
import { currentTeamIdentity } from '@/module/teams/http';
import { operateAgentConfig } from '@/module/agent-configs/service';
import { agentConfigFailure, readAgentConfigBody } from '@/module/agent-configs/http';
import { UserAgentConfigError } from '@/module/agent-configs/files';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Browser V2 endpoint. Existing user/team/DevBox routes retain their V1 defaults. */
export async function POST(request: Request) {
  const actor = await currentTeamIdentity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const input = await readAgentConfigBody(request);
    if (input.protocolVersion !== undefined && input.protocolVersion !== 2) throw new UserAgentConfigError('此入口仅支持 Agent 协议 v2');
    return NextResponse.json(await operateAgentConfig(actor, { ...input, protocolVersion: 2 }));
  } catch (error) { return agentConfigFailure(error); }
}
