import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { chatSettings } from '@/module/tasks/app-server';
import { ensureFeatureProviderSessions } from '@/module/tasks/chat-session-transfer';
import { getChatForOperator, getTaskForChatOwner } from '@/module/tasks/registry';
import { isChatProvider } from '@/module/tasks/providers';
import { shellResumeCommand } from '@/module/tasks/shellResumeCommand.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const chat = await getChatForOperator(identity.ssoId, params.chatId, { allowSharedContinue: true });
    if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
    // Native shell resume bypasses the Agent generation fence and uses ordinary
    // provider storage. Temporary chats are resumed only through their side panel.
    if (chat.chat_kind === 'temporary-chat') return NextResponse.json({ ok: true, resumeCommand: null });
    if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
    if (!isChatProvider(chat.provider) || (chat.provider === 'dsh' || chat.provider === 'antigravity') || !chat.session_id) {
      return NextResponse.json({ ok: true, resumeCommand: null });
    }
    const settings = chatSettings(chat.settings_json);
    const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    if (chat.chat_kind === 'feature-chat' && task.requirement_id) {
      await ensureFeatureProviderSessions({
        targetAgentId: task.agent_id,
        taskId: task.task_id,
        requirementId: task.requirement_id,
      });
    }
    return NextResponse.json({
      ok: true,
      resumeCommand: shellResumeCommand({
        provider: chat.provider,
        taskId: chat.task_id,
        sessionId: chat.session_id,
        cwdPath: settings.cwdPath ?? '.',
        featureId: chat.chat_kind === 'feature-chat' ? String(task.requirement_id ?? '') : undefined,
      }),
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
