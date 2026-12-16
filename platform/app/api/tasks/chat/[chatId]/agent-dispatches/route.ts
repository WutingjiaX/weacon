import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { parseSession, SESSION_COOKIE_NAME } from '@/module/auth';
import { listAgentChatChildren } from '@/module/tasks/agent-chats';
import { listWebAgentWorkspaceDispatches } from '@/module/tasks/agent-workspace-mention';
import { getChatForViewer, getTaskForViewer } from '@/module/tasks/registry';
import { resolveReadyResources } from '@/module/tasks/resources';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token && parseSession(token);
  if (!identity) return NextResponse.json({ ok: false }, { status: 401 });
  const chat = await getChatForViewer(identity.ssoId, params.chatId);
  if (!chat || !await getTaskForViewer(identity.ssoId, chat.task_id)) return NextResponse.json({ ok: false }, { status: 404 });
  const [children, workspaces] = await Promise.all([listAgentChatChildren(chat.chat_id), listWebAgentWorkspaceDispatches(chat.chat_id, identity)]);
  const dispatches = [...children, ...workspaces].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const attachments = new Map<string, Awaited<ReturnType<typeof resolveReadyResources>>>();
  const rows = [];
  for (const { sourceResourceIds, actorId, actorName, actorAvatar, ...row } of dispatches) {
    const resourceKey = row.messageId;
    if (!attachments.has(resourceKey)) {
      const ids = typeof sourceResourceIds === 'string' ? JSON.parse(sourceResourceIds) : sourceResourceIds;
      attachments.set(resourceKey, Array.isArray(ids)
        ? await resolveReadyResources(chat.owner_sso_id, chat.chat_id, ids).catch(() => []) : []);
    }
    rows.push({ ...row, actor: { id: actorId, name: actorName, avatar: actorAvatar }, resources: attachments.get(resourceKey) });
  }
  return NextResponse.json({ ok: true, dispatches: rows });
}
