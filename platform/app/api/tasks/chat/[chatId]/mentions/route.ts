import { NextResponse } from 'next/server';
import { rankSkills } from '@/app/lib/skillSearch.mjs';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { queryAgentFiles } from '@/module/agents/files';
import { querySharedChatFiles, sharedWorktreePath } from '@/module/tasks/shared-chat-file-candidates';
import { DevboxAccessError } from '@/module/agents/access';
import { chatSettings, queryAppServerOptions } from '@/module/tasks/app-server';
import { getInteractiveChatContext } from '@/module/tasks/claude';
import { listMentionableChats } from '@/module/tasks/registry';

import { listUserSessionReferenceCandidates } from '@/module/tasks/user-session-reference-sources';
import { teamActorIds } from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function matches(value: string, query: string): boolean {
  let index = 0;
  const source = value.toLocaleLowerCase();
  for (const char of query.toLocaleLowerCase()) {
    index = source.indexOf(char, index);
    if (index < 0) return false;
    index += 1;
  }
  return true;
}

function matchesAny(values: unknown[], query: string): boolean {
  return values.some((value) => matches(String(value ?? ''), query));
}

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const url = new URL(req.url);
    const query = String(url.searchParams.get('q') ?? '').trim().slice(0, 200);
    if (url.searchParams.get('scope') === 'devbox-targets') {
      const { searchDevboxTargets, DevboxTargetError } = await import('@/module/tasks/devbox-target-mentions');
      const { TaskChatCreationError } = await import('@/module/tasks/create-task-chat');
      try {
        return NextResponse.json({ ok: true, ...await searchDevboxTargets(identity, params.chatId, query,
          url.searchParams.get('devboxId') ?? undefined, url.searchParams.get('after') ?? undefined) });
      } catch (error) {
        if (error instanceof DevboxTargetError || error instanceof TaskChatCreationError) {
          return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
        }
        throw error;
      }
    }
    const { chat, task } = await getInteractiveChatContext(identity.ssoId, params.chatId);
    // Opt-in scope: legacy callers keep their existing team-based candidates.
    if (url.searchParams.get('scope') === 'tasks-tree') {
      const after = url.searchParams.get('after') ?? '0';
      if (!/^\d{1,20}$/.test(after)) return NextResponse.json({ ok: false, error: '无效分页参数' }, { status: 400 });
      const { searchChatTree } = await import('@/module/tasks/chat-tree-search');
      return NextResponse.json({ ok: true, ...await searchChatTree(identity, params.chatId, query, after) });
    }
    const featureChat = chat.chat_kind === 'feature-chat';
    const settings = chatSettings(chat.settings_json);
    const requestedRepo = url.searchParams.get('cwdRepo') || undefined;
    const selectedRepo = featureChat ? undefined : settings.cwdRepo ?? requestedRepo;
    const cwdRepo = selectedRepo && task.repos.some((repo) => repo.name === selectedRepo) ? selectedRepo : undefined;
    const cwdPath = featureChat
      ? '.'
      : String(url.searchParams.get('cwdPath') ?? '.').replace(/^\.\//, '').replace(/\/$/, '') || '.';
    const worktreeBase = `tasks/${task.task_id}/worktree${cwdRepo ? `/${cwdRepo}` : ''}`;
    const fileBase = cwdPath === '.'
      ? worktreeBase
      : `${worktreeBase}/${cwdPath}`;
    const sharedBase = chat.viewer_access === 'shared'
      ? [cwdRepo && sharedWorktreePath(cwdRepo), sharedWorktreePath(cwdPath)].filter(Boolean).join('/')
      : '';
    const kinds = new Set((url.searchParams.get('kinds') || 'file,skill,user,chat').split(','));
    if (chat.provider === 'dsh') kinds.delete('file');
    const agentItems = kinds.has('agent') && chat.chat_kind !== 'temporary-chat' && !chat.parent_chat_id
      ? (await (await import('@/module/tasks/chat-agent-mentions')).listChatAgentCandidates(identity,
        true))
        .filter((item) => matchesAny([item.label, item.detail], query))
      : [];
    const people = kinds.has('user')
      ? await listUserSessionReferenceCandidates({
          taskId: task.task_id, actorIds: teamActorIds(identity), currentChatId: chat.chat_id,
          includeChats: url.searchParams.get('includeUserChats') === '1',
        })
      : [];
    const userItems = people
      .filter((person) => matchesAny([person.label, person.email, person.userId], query))
      .map(({ sources: _sources, ...person }) => ({ ...person, id: `user:${person.userId}`,
        description: person.enabled ? `${person.chatCount} 个对话 · ${person.sessionCount} 个 session` : '尚无可读取的 session' }));
    const filesPromise = kinds.has('file') && chat.provider !== 'traex' && task.repos.length > 0
      ? chat.viewer_access === 'shared'
        ? querySharedChatFiles(task, { path: sharedBase, recursive: Boolean(query),
            query: query || undefined, kinds: ['file'], maxDepth: 20, limit: 30 })
        : queryAgentFiles(chat.viewer_access === 'owner' ? identity : chat.owner_sso_id, task.agent_id, {
          rootId: 'weacon-home',
          path: fileBase,
          recursive: Boolean(query),
          query: query || undefined,
          kinds: ['file'],
          maxDepth: 20,
          limit: 30,
        })
      : Promise.resolve({ entries: [] });
    const files = await filesPromise;
    const fileItems = files.entries
      .map((file) => ({
        kind: 'file',
        id: file.id,
        label: file.name,
        path: file.relativePath,
        detail: file.relativePath.includes('/') ? file.relativePath.slice(0, file.relativePath.lastIndexOf('/')) : '',
      }))
      .filter((file) => matchesAny([file.label, file.detail], query));
    const codexOptions = chat.provider !== 'claude-code' && kinds.has('skill')
      ? await queryAppServerOptions(identity.ssoId, params.chatId, cwdRepo, cwdPath)
      : null;
    const skillItems = codexOptions
      ? rankSkills(codexOptions.skills as Array<Record<string, unknown>>, query, 30)
          .map((skill) => {
            const name = String(skill.name ?? '');
            const displayLabel = String(skill.label ?? '');
            const description = String(skill.description ?? '');
            return {
              kind: 'skill',
              id: `skill:${name}`,
              ...skill,
              label: name || displayLabel,
              description: displayLabel && displayLabel !== name
                ? `${displayLabel}${description ? ` · ${description}` : ''}`
                : description,
            };
          })
      : [];
    const chatListTaskId = String(url.searchParams.get('taskId') || task.task_id);
    const chats = kinds.has('chat') ? await listMentionableChats(identity.ssoId, chatListTaskId) : [];
    const chatItems = chats
      .filter((item) => item.chat_id !== params.chatId)
      .map((item, mentionOrder) => {
        const ownerDetail = item.collaboration_role
          ? `${item.collaboration_role === 'initiator' ? '问询' : '受询'} · ${item.collaborator_email || '协同用户'}`
          : item.owner_sso_id !== identity.ssoId
            ? `${item.owner_name || item.owner_email || '其他用户'} · ${item.provider === 'codex' ? 'Codex' : item.provider === 'traex' ? 'TraeX' : item.provider === 'pi' ? 'Pi' : 'Claude Code'}`
          : item.provider === 'codex' ? 'Codex' : item.provider === 'traex' ? 'TraeX' : item.provider === 'pi' ? 'Pi' : 'Claude Code';
        return {
          kind: 'chat',
          id: `chat:${item.chat_id}`,
          label: item.title || '未命名会话',
          chatId: item.chat_id,
          provider: item.provider,
          requirementName: item.requirement_name || undefined,
          mentionOrder,
          detail: item.requirement_name ? `${item.requirement_name} · ${ownerDetail}` : ownerDetail,
          createdAt: item.created_at,
        };
      })
      .filter((item) => matchesAny([item.label, item.detail], query));
    return NextResponse.json({ ok: true, items: [...agentItems, ...userItems, ...fileItems, ...skillItems, ...chatItems] });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: err instanceof DevboxAccessError ? 403 : 502 });
  }
}
