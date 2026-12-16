import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { DevboxAccessError, DevboxSharingError, requireDevboxUse } from '@/module/agents/access';
import { getTaskForManager } from '@/module/tasks/access';
import { getChatForOperator } from '@/module/tasks/registry';
import { temporaryChatView, resetMainChatTemporary } from '@/module/tasks/temporary-chat';
import { TemporaryChatError } from '@/module/tasks/temporary-chat-store';
import { blockingSetupFailure } from '@/module/tasks/setup-readiness';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function context(mainChatId: string) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) throw new TemporaryChatError('未登录', 401);
  const main = await getChatForOperator(identity.ssoId, mainChatId);
  if (!main || !['task-chat', 'feature-chat'].includes(main.chat_kind)) throw new TemporaryChatError('主对话不存在或无操作权限', 404);
  const task = await getTaskForManager(identity, main.task_id);
  if (!task || task.workspace_kind !== 'task') throw new TemporaryChatError('工作区不存在或无操作权限', 404);
  await requireDevboxUse(task.agent_id, identity);
  return { task, main };
}

function failure(error: unknown) {
  const status = error instanceof TemporaryChatError || error instanceof DevboxAccessError || error instanceof DevboxSharingError ? error.status : 503;
  return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '临时对话暂不可用' }, { status });
}

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  try {
    const { task, main } = await context(params.chatId);
    return NextResponse.json(await temporaryChatView(task, undefined, main), { headers: { 'cache-control': 'no-store' } });
  } catch (error) { return failure(error); }
}

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  try {
    const { task, main } = await context(params.chatId);
    const input = await req.json().catch(() => null) as { requestId?: unknown; expectedGeneration?: unknown; provider?: unknown } | null;
    if (!input || typeof input.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId)
      || typeof input.expectedGeneration !== 'number' || !Number.isSafeInteger(input.expectedGeneration)
      || input.expectedGeneration < 0 || input.expectedGeneration >= Number.MAX_SAFE_INTEGER || input.provider !== undefined) {
      throw new TemporaryChatError('新建请求参数无效；Agent 类型由主对话决定', 400);
    }
    if (task.archived_at || task.archive_job_id || ['deleting', 'delete_failed', 'archiving', 'archived'].includes(task.status)
      || task.worktree_status !== 'ready' || blockingSetupFailure(task)) throw new TemporaryChatError('工作区未就绪、初始化失败或已归档');
    return NextResponse.json(await resetMainChatTemporary(task, main, { requestId: input.requestId.toLowerCase(), expectedGeneration: input.expectedGeneration }));
  } catch (error) { return failure(error); }
}
