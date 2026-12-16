import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { shareUserAgentConfig, UserAgentConfigError } from '@/module/user-agent-configs/registry';
import { getAgentConfig, operateAgentConfig } from '@/module/agent-configs/service';
import { teamAgentConfigSchemaAvailable } from '@/module/agent-configs/schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(_request: Request, { params: routeParams }: { params: Promise<{ agentId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token ? parseSession(token) : null;
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const id = Number(params.agentId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return NextResponse.json({ ok: false, error: '无效的 Agent ID' }, { status: 400 });
  }
  try {
    if (await teamAgentConfigSchemaAvailable()) {
      const config = await getAgentConfig(actor, { operation: 'get', scope: 'personal', id });
      return NextResponse.json(await operateAgentConfig(actor, { operation: 'share', scope: 'personal', id, expectedVersion: config.version }));
    }
    return NextResponse.json({ ok: true, shareToken: await shareUserAgentConfig(actor.ssoId, id) });
  } catch (error) {
    const status = error instanceof UserAgentConfigError ? error.status : 500;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status });
  }
}
