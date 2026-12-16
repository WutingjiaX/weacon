import { cookies } from 'next/headers';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { importUserAgentConfig, UserAgentConfigError } from '@/module/user-agent-configs/registry';
import { operateAgentConfig } from '@/module/agent-configs/service';
import { teamAgentConfigSchemaAvailable } from '@/module/agent-configs/schema';
import { readAgentConfigBody } from '@/module/agent-configs/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const sessionToken = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = sessionToken ? parseSession(sessionToken) : null;
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await readAgentConfigBody(request);
    if (await teamAgentConfigSchemaAvailable()) return NextResponse.json(await operateAgentConfig(actor, {
      ...body, operation: 'import', scope: 'personal', requestId: body.requestId ?? randomUUID(),
    }));
    const agent = await importUserAgentConfig(actor.ssoId, body.shareToken, body.mode);
    return NextResponse.json({ ok: true, agent });
  } catch (error) {
    const status = error instanceof UserAgentConfigError ? error.status : 500;
    const code = error instanceof UserAgentConfigError ? error.code : undefined;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error), code }, { status });
  }
}
