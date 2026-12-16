import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { deleteUserAgentConfig, updateUserAgentConfig, UserAgentConfigError } from '@/module/user-agent-configs/registry';
import { getAgentConfig, operateAgentConfig } from '@/module/agent-configs/service';
import { teamAgentConfigSchemaAvailable } from '@/module/agent-configs/schema';
import { agentConfigFailure, readAgentConfigBody } from '@/module/agent-configs/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ agentId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token ? parseSession(token) : null;
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try { return NextResponse.json({ ok: true, agent: await getAgentConfig(actor, { operation: 'get', scope: 'personal', id: Number(params.agentId) }) }); }
  catch (error) { return agentConfigFailure(error); }
}

export async function PUT(request: Request, { params: routeParams }: { params: Promise<{ agentId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token ? parseSession(token) : null;
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const id = Number(params.agentId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return NextResponse.json({ ok: false, error: '无效的 Agent ID' }, { status: 400 });
  }
  try {
    const body = await readAgentConfigBody(request);
    if (body.description !== undefined || body.defaultProvider !== undefined || body.repositoryTemplate !== undefined || body.devboxIds !== undefined || body.boundWorkspace !== undefined || await teamAgentConfigSchemaAvailable()) {
      return NextResponse.json(await operateAgentConfig(actor, { ...body, operation: 'update', scope: 'personal', id }));
    }
    const agent = await updateUserAgentConfig(actor.ssoId, id, {
      name: body.name,
      agentsMd: body.agentsMd,
      skills: body.skills,
      files: body.files,
      expectedUpdatedAt: body.expectedUpdatedAt,
    });
    return NextResponse.json({ ok: true, agent });
  } catch (error) {
    const status = error instanceof UserAgentConfigError ? error.status : 500;
    const code = error instanceof UserAgentConfigError ? error.code : undefined;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error), code }, { status });
  }
}

export async function DELETE(request: Request, { params: routeParams }: { params: Promise<{ agentId: string }> }) {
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
      const body = await readAgentConfigBody(request);
      const config = await getAgentConfig(actor, { operation: 'get', scope: 'personal', id });
      return NextResponse.json(await operateAgentConfig(actor, { ...body, operation: 'delete', scope: 'personal', id, expectedVersion: body.expectedVersion ?? config.version }));
    }
    await deleteUserAgentConfig(actor.ssoId, id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    const status = error instanceof UserAgentConfigError ? error.status : 500;
    const code = error instanceof UserAgentConfigError ? error.code : undefined;
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error), code }, { status });
  }
}
