import { cookies } from 'next/headers';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { createUserAgentConfig, listUserAgentConfigs, UserAgentConfigError } from '@/module/user-agent-configs/registry';
import { listConfigSummaries, operateAgentConfig } from '@/module/agent-configs/service';
import { teamAgentConfigSchemaAvailable } from '@/module/agent-configs/schema';
import { readAgentConfigBody } from '@/module/agent-configs/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

function failure(error: unknown) {
  const status = error instanceof UserAgentConfigError ? error.status : 500;
  return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status });
}

export async function GET(request: Request) {
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    if (new URL(request.url).searchParams.get('view') === 'summary') {
      return NextResponse.json({ ok: true, agents: await listConfigSummaries(actor, { type: 'personal' }) });
    }
    return NextResponse.json({ ok: true, agents: await listUserAgentConfigs(actor.ssoId) });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await readAgentConfigBody(request);
    if (body.description !== undefined || body.defaultProvider !== undefined || body.repositoryTemplate !== undefined || body.devboxIds !== undefined || body.boundWorkspace !== undefined || await teamAgentConfigSchemaAvailable()) {
      return NextResponse.json(await operateAgentConfig(actor, { ...body, operation: 'create', scope: 'personal', requestId: body.requestId ?? randomUUID() }));
    }
    const files = body.agentsMd === undefined && body.skills === undefined && body.files === undefined
      ? undefined
      : { agentsMd: body.agentsMd, skills: body.skills, files: body.files };
    return NextResponse.json({ ok: true, agent: await createUserAgentConfig(actor.ssoId, body.name, files) });
  } catch (error) {
    return failure(error);
  }
}
