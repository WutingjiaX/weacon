import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getChatForOperator, getTaskForChatOwner } from '@/module/tasks/registry';
import { resolveChatResourceCwd } from '@/module/tasks/resource-path';
import { relativeFileLink, resolveRelativeFile } from '@/app/lib/relativeFileLink.mjs';
import { withBase } from '@/app/lib/basePath';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'private, no-store' };
  const fail = (error: string, status: number) => NextResponse.json({ ok: false, error }, { status, headers });
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return fail('未登录', 401);
  const url = new URL(request.url);
  const chatId = url.searchParams.get('chatId');
  const file = relativeFileLink(url.searchParams.get('href'));
  if (!chatId || !file) return fail('文件地址无效', 400);
  const chat = await getChatForOperator(identity.ssoId, chatId, { allowSharedContinue: true });
  if (!chat) return fail('会话不存在', 404);
  const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
  if (!task) return fail('任务不存在', 404);
  const cwd = resolveChatResourceCwd(task.repos, chat.settings_json);
  const filePath = resolveRelativeFile(cwd, file.path);
  if (!filePath) return fail('文件路径超出工作区', 400);
  const resource = `tasks/${task.task_id}/worktree/${filePath}${file.line ? `:${file.line}` : ''}`;
  const target = withBase(`/tasks?${new URLSearchParams({ task: task.task_id, chat: chatId, resource })}`);
  if (request.headers.get('accept') === 'application/json') {
    return NextResponse.json({ taskId: task.task_id, filePath, line: file.line, target }, { headers });
  }
  return new Response(null, { status: 307, headers: { ...headers, Location: target } });
}
