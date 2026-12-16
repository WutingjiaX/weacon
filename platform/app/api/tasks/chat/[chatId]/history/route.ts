import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import { getChatForViewer, getTaskForViewer, listChatEvents, listChatFailureEvents } from '@/module/tasks/registry';
import { providerAction } from '@/module/tasks/providers';
import { mergeNativeHistoryFailures } from '@/app/lib/appServerHistory.mjs';
import { attributeChatEvents } from '@/module/tasks/chat-message-attributions';
import { latestUnreadChatCompletion } from '@/module/notifications/registry';
import { completedChatTurnBounds } from '@/module/tasks/chat-status-lifecycle';
import { chatSettings } from '@/module/tasks/app-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identityOr401() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

// GET /api/tasks/chat/[chatId]/history — ask the owning DevBox to translate the
// provider's native session JSONL. Durable chat-failed callbacks supplement
// native history because provider JSONL does not retain terminal error detail;
// all callback rows remain the fallback for old or offline agents.
export async function GET(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await identityOr401();
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const chat = await getChatForViewer(identity.ssoId, params.chatId);
    if (!chat) return NextResponse.json({ ok: false, error: 'chat not found' }, { status: 404 });
    const storedMode = chatSettings(chat.settings_json)?.collaborationMode;
    const collaboration = {
      collaborationPrompt: chat.collaboration_prompt ?? null,
      ...(storedMode === 'plan' || storedMode === 'default' ? { collaborationMode: storedMode } : {}),
    };
    if (!chat.session_id && chat.provider !== 'antigravity') {
      const callbackEvents = await listChatEvents(chat.owner_sso_id, params.chatId, chat.provider);
      return NextResponse.json({ ok: true, events: await attributeChatEvents(params.chatId, callbackEvents, identity.ssoId), ...collaboration, historySource: 'callbacks', callbackCursor: 0 });
    }

    const task = await getTaskForViewer(identity.ssoId, chat.task_id);
    if (!task) return NextResponse.json({ ok: false, error: 'task not found' }, { status: 404 });
    // Sample before reading the native transcript so this response can never
    // acknowledge a completion that arrived while the snapshot was loading.
    const includeCompletionWatermark = new URL(req.url).searchParams.get('completionWatermark') === '1';
    const completion = includeCompletionWatermark && chat.owner_sso_id === identity.ssoId
      ? await latestUnreadChatCompletion(identity.ssoId, chat.chat_id).catch(() => null) : null;
    let nativeHistoryUnavailable = true;
    try {
      const dispatch = await dispatchAction(task.agent_id, {
        type: providerAction(chat.provider),
        payload: {
          operation: 'history',
          taskId: task.task_id,
          chatId: chat.chat_id,
          sessionId: chat.session_id ?? '',
        },
      }, { timeoutMs: 60_000 });
      const body = (dispatch.body ?? {}) as {
        ok?: boolean;
        error?: string;
        result?: { source?: string; sessionPath?: string; events?: unknown[] };
      };
      const nativeEvents = Array.isArray(body.result?.events) ? body.result.events : [];
      if (!dispatch.ok || body.ok !== true || nativeEvents.length === 0) {
        // An unstarted Antigravity Chat can have a valid empty projection.
        nativeHistoryUnavailable = !(dispatch.ok && body.ok === true && !chat.session_id
          && chat.provider === 'antigravity' && body.result?.source === 'antigravity-projection'
          && Array.isArray(body.result.events));
        throw new Error(body.error ?? `native session history unavailable (status ${dispatch.status})`);
      }
      const callbackEvents = await listChatFailureEvents(chat.owner_sso_id, params.chatId, chat.provider);
      const events = mergeNativeHistoryFailures(nativeEvents, callbackEvents);
      return NextResponse.json({
        ok: true,
        events: await attributeChatEvents(params.chatId, events, identity.ssoId),
        ...collaboration,
        historySource: 'devbox-session',
        ...(completion ? { completion: {
          ...completion,
          ...completedChatTurnBounds(chat.settings_json, chat.chat_id, completion.actionId),
        } } : {}),
        callbackCursor: 0,
      });
    } catch (error) {
      if (chat.chat_kind === 'local-chat') return NextResponse.json({ ok: false, code: 'LOCAL_SESSION_UNAVAILABLE',
        error: '本地原生会话暂不可用，请确认来源设备在线且会话文件仍存在',
        historySource: 'unavailable' }, { status: 503 });
      const callbackEvents = await listChatEvents(chat.owner_sso_id, params.chatId, chat.provider);
      return NextResponse.json({
        ok: true,
        events: await attributeChatEvents(params.chatId, callbackEvents, identity.ssoId),
        ...collaboration,
        historySource: 'callbacks',
        ...(includeCompletionWatermark && nativeHistoryUnavailable ? { nativeHistoryUnavailable: true } : {}),
        callbackCursor: 0,
      });
    }
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
