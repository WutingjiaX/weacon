import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { randomUUID } from 'node:crypto';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { createChat, getTaskForViewer, listTaskChatBoard, listTaskChatRoots, listTaskChatSubtree, resolveTaskChatRoot } from '@/module/tasks/registry';
import type { ChatProvider } from '@/module/tasks/registry';
import { createDirectAgentChat } from '@/module/tasks/agent-chats';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import { isChatProvider } from '@/module/tasks/providers';
import { authorizeTaskChatTarget, canCreateTaskChat, recordTaskChatCreation, TaskChatCreationError, withReadyChatTask } from '@/module/tasks/create-task-chat';
import {
  DevboxAccessError,
  DevboxSharingError,
  requireDevboxUse,
} from '@/module/agents/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

// DevBox users may list every creator's chats in a shared task.
export async function GET(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    await requireDevboxUse(task.agent_id, identity);
    const search = new URL(req.url).searchParams;
    const view = search.get('view');
    if (view === 'roots') {
      return NextResponse.json({ ok: true, chats: await listTaskChatRoots(identity.ssoId, params.taskId) });
    }
    if (view === 'board') {
      return NextResponse.json({ ok: true, ...await listTaskChatBoard(identity.ssoId, params.taskId) });
    }
    if (view === 'path' || view === 'subtree') {
      const chatId = search.get(view === 'path' ? 'chatId' : 'rootChatId');
      if (!chatId || chatId.length > 64 || chatId.trim() !== chatId) {
        return NextResponse.json({ ok: false, error: 'invalid chat ID' }, { status: 400 });
      }
      if (view === 'path') {
        const rootChatId = await resolveTaskChatRoot(identity.ssoId, params.taskId, chatId);
        return rootChatId
          ? NextResponse.json({ ok: true, rootChatId })
          : NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
      }
      const chats = await listTaskChatSubtree(identity.ssoId, params.taskId, chatId);
      return chats
        ? NextResponse.json({ ok: true, chats })
        : NextResponse.json({ ok: false, error: 'root chat not found' }, { status: 404 });
    }
    const { chats } = await listTaskChatBoard(identity.ssoId, params.taskId);
    return NextResponse.json({ ok: true, chats });
  } catch (err) {
    if (err instanceof DevboxAccessError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    if (err instanceof DevboxSharingError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

// POST /api/tasks/[taskId]/chats — start a provider-pinned chat under a task.
// Body: { provider: 'claude-code' | 'codex' | 'traex', title? }
export async function POST(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await authorizeTaskChatTarget(identity, params.taskId);
    if (!canCreateTaskChat(task)) {
      return NextResponse.json({ ok: false, error: '任务未就绪或已归档，不可创建对话' }, { status: 409 });
    }
    const body = (await req.json().catch(() => ({}))) as { provider?: string; title?: string; agentRef?: unknown; requestId?: unknown };
    if (body.agentRef !== undefined) {
      const result = await createDirectAgentChat({
        actor: identity, taskId: params.taskId, devboxId: task.agent_id,
        target: body.agentRef, requestId: body.requestId, title: String(body.title ?? '').trim().slice(0, 255),
      });
      await recordTaskChatCreation(identity.ssoId, result.chatId, params.taskId, result.provider);
      return NextResponse.json({ ok: true, ...result });
    }
    const provider = String(body.provider ?? '') as ChatProvider;
    if (!isChatProvider(provider)) {
      return NextResponse.json({ ok: false, error: 'invalid chat provider' }, { status: 400 });
    }
    const chatId = randomUUID();
    await withReadyChatTask(task, (transaction) => createChat({
      chatId,
      taskId: params.taskId,
      ownerSsoId: identity.ssoId,
      provider,
      chatKind: 'task-chat',
      title: String(body.title ?? '').trim() || undefined,
    }, transaction));
    await recordTaskChatCreation(identity.ssoId, chatId, params.taskId, provider);
    return NextResponse.json({ ok: true, chatId, provider });
  } catch (err) {
    if (err instanceof UserAgentConfigError || err instanceof DevboxAccessError || err instanceof DevboxSharingError || err instanceof TaskChatCreationError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
