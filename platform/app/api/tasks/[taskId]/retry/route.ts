import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { DevboxAccessError, requireDevboxUse } from '@/module/agents/access';
import { retryFailedTaskCreate } from '@/module/tasks/create-retry';
import { getTaskForViewer } from '@/module/tasks/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

export async function POST(_req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const visibleTask = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!visibleTask) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    if (visibleTask.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(visibleTask)!;
    await requireDevboxUse(visibleTask.agent_id, identity);
    const result = await retryFailedTaskCreate(params.taskId);
    if (!result.accepted) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    return NextResponse.json(
      { ok: true, accepted: true, actionId: result.actionId, outcomeUnknown: result.outcomeUnknown },
      { status: 202 },
    );
  } catch (error) {
    if (error instanceof DevboxAccessError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
