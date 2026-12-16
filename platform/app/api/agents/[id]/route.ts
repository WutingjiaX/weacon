import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getAgent, deleteAgent, updateAgentName, updateDefaultAiAgentProvider } from '@/module/agents/registry';
import { clearDefaultDevboxAgentId, setDefaultDevboxAgentId } from '@/module/auth/user-settings';
import { hasPendingRestart } from '@/module/agents/restart';
import { isChatProvider } from '@/module/tasks/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function ownedAgent(agentId: string, ssoId: string) {
  const agent = await getAgent(agentId);
  return agent?.owner_sso_id === ssoId ? agent : null;
}

// PATCH /api/agents/[id] — update the name or optional defaults.
export async function PATCH(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }
  try {
    const agent = await ownedAgent(params.id, identity.ssoId);
    if (!agent) {
      return NextResponse.json({ ok: false, error: 'DevBox 不存在' }, { status: 404 });
    }
    const body = (await req.json()) as { name?: unknown; isDefault?: unknown; defaultAiAgentProvider?: unknown };
    if (typeof body.isDefault === 'boolean') {
      if (body.isDefault) await setDefaultDevboxAgentId(identity.ssoId, params.id);
      else await clearDefaultDevboxAgentId(identity.ssoId, params.id);
      return NextResponse.json({ ok: true, isDefault: body.isDefault });
    }
    if (body.defaultAiAgentProvider === null || typeof body.defaultAiAgentProvider === 'string') {
      const provider = body.defaultAiAgentProvider;
      if (provider !== null && !isChatProvider(provider)) {
        return NextResponse.json({ ok: false, error: '不支持的 AI Agent' }, { status: 400 });
      }
      await updateDefaultAiAgentProvider(params.id, identity.ssoId, provider);
      return NextResponse.json({ ok: true, defaultAiAgentProvider: provider });
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      return NextResponse.json({ ok: false, error: '名称不能为空' }, { status: 400 });
    }
    if (name.length > 255) {
      return NextResponse.json({ ok: false, error: '名称不能超过 255 个字符' }, { status: 400 });
    }
    await updateAgentName(params.id, name);
    return NextResponse.json({ ok: true, name });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}

// DELETE /api/agents/[id] — remove a DevBox from the platform.
//
// This only deletes the agents row; it does NOT stop the machine's processes.
// The DevBox page first dispatches the `shutdown` action (POST .../action) so
// the supervision stack is gone, THEN calls this. Ownership is enforced here:
// a user can only delete a DevBox bound to their own sso_id, so one user can't
// remove another's machine by guessing an agent_id.
export async function DELETE(_req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }
  try {
    const agent = await ownedAgent(params.id, identity.ssoId);
    // 404 whether it truly doesn't exist or it isn't the caller's — don't leak
    // the existence of other users' agents.
    if (!agent) {
      return NextResponse.json({ ok: false, error: 'DevBox 不存在' }, { status: 404 });
    }
    if (await hasPendingRestart(params.id)) {
      return NextResponse.json({ ok: false, error: 'DevBox 正在重启或结果尚未确认，请先完成重连' }, { status: 409 });
    }
    const deleted = await deleteAgent(params.id);
    if (deleted) await clearDefaultDevboxAgentId(identity.ssoId, params.id);
    return NextResponse.json({ ok: deleted });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
