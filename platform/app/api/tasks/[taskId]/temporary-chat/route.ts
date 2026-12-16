import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { DevboxAccessError, DevboxSharingError, requireDevboxUse } from '@/module/agents/access';
import { getTaskForManager } from '@/module/tasks/access';
import { temporaryChatView } from '@/module/tasks/temporary-chat';
import { TemporaryChatError } from '@/module/tasks/temporary-chat-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function context(taskId: string) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) throw new TemporaryChatError('未登录', 401);
  const task = await getTaskForManager(identity, taskId);
  if (!task || task.workspace_kind !== 'task') throw new TemporaryChatError('工作区不存在或无操作权限', 404);
  await requireDevboxUse(task.agent_id, identity);
  return task;
}

function failure(error: unknown) {
  const status = error instanceof TemporaryChatError || error instanceof DevboxAccessError || error instanceof DevboxSharingError
    ? error.status : 503;
  return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '临时对话暂不可用' }, { status });
}

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  try {
    return NextResponse.json(await temporaryChatView(await context(params.taskId), []), { headers: { 'cache-control': 'no-store' } });
  } catch (error) { return failure(error); }
}

export async function POST(_req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  try {
    await context(params.taskId);
    throw new TemporaryChatError('临时对话现按主对话独立，请刷新页面并选择主对话');
  } catch (error) { return failure(error); }
}
