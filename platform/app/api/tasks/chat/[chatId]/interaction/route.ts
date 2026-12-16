import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import { getInteractiveChatContext } from '@/module/tasks/claude';
import { queryChatSteering, steeringReasonText } from '@/module/tasks/chat-steering';
import { requireDevboxUse } from '@/module/agents/access';
import { chatSettings } from '@/module/tasks/app-server';
import { chatRequestIdentity, chatRequestOrchestrator } from '@/module/tasks/chat-request-identity';
import { questionInteractionAction } from '@/module/tasks/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function interactionAction(provider: string): ReturnType<typeof questionInteractionAction> {
  return provider === 'pi' ? null : questionInteractionAction(provider);
}

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await chatRequestIdentity(req, async () => {
    const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
    return token ? parseSession(token) : null;
  });
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const orchestrator = await chatRequestOrchestrator(req, params.chatId);
    const context = orchestrator ?? await getInteractiveChatContext(identity.ssoId, params.chatId);
    if (context.chat.chat_kind === 'local-chat') {
      const snapshot = await (await import('@/module/tasks/registry')).getChatRuntimeSnapshot(context.chat.chat_id);
      return NextResponse.json({ ok: true, local: true, pending: null, active: snapshot.running, turnActive: snapshot.running, run_state: snapshot.run_state });
    }
    const messageId = new URL(req.url).searchParams.get('messageId');
    if (messageId) {
      if (context.chat.viewer_access !== 'shared') await requireDevboxUse(context.task.agent_id, identity);
      const result = await queryChatSteering(context.chat.owner_sso_id, params.chatId, messageId);
      return NextResponse.json(result, { status: result.status });
    }
    const settings = chatSettings(context.chat.settings_json);
    const actionType = interactionAction(context.chat.provider);
    if (!actionType) {
      return NextResponse.json({ ok: true, pending: null, active: false });
    }
    const dispatch = await dispatchAction(context.task.agent_id, {
      type: actionType,
      payload: {
        operation: 'interaction-state',
        cwdRepo: context.chat.chat_kind === 'feature-chat' ? undefined : settings.cwdRepo,
        cwdPath: context.chat.chat_kind === 'feature-chat' ? '.' : settings.cwdPath ?? '.',
        taskId: context.task.task_id,
        chatId: context.chat.chat_id,
        sessionId: context.chat.session_id,
      },
    });
    const body = (dispatch.body ?? {}) as {
      ok?: boolean;
      result?: {
        steering?: { supported?: boolean; canSteer?: boolean; runId?: string; reason?: string };
        pending?: unknown;
        active?: boolean;
        turnActive?: boolean;
        phase?: 'idle' | 'responding' | 'background' | 'awaiting-user';
        backgroundTasks?: unknown[];
      };
      error?: string;
    };
    if (orchestrator) {
      await chatRequestOrchestrator(req, params.chatId);
      return NextResponse.json({ ok: dispatch.ok && body.ok === true, active: body.result?.active === true,
        turnActive: body.result?.turnActive, phase: body.result?.phase }, { status: dispatch.status });
    }
    return NextResponse.json({
      ok: dispatch.ok && body.ok === true,
      steering: body.result?.steering ? { ...body.result.steering, reason: steeringReasonText(body.result.steering.reason) } : { supported: false, canSteer: false, reason: '当前 Agent 尚不支持直接插入，请升级 Agent' },
      pending: body.result?.pending ?? null,
      active: body.result?.active === true,
      turnActive: body.result?.turnActive,
      phase: body.result?.phase,
      backgroundTasks: body.result?.backgroundTasks ?? [],
      error: body.error,
    }, { status: dispatch.status });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const identity = await chatRequestIdentity(req, async () => {
    const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
    return token ? parseSession(token) : null;
  });
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = (await req.json()) as { requestId?: string; answers?: Record<string, string | string[]>; decision?: string };
    const requestId = String(body.requestId ?? '').trim();
    if (!requestId || (!body.decision && (!body.answers || typeof body.answers !== 'object'))) {
      return NextResponse.json({ ok: false, error: '缺少交互回答' }, { status: 400 });
    }
    const context = await getInteractiveChatContext(identity.ssoId, params.chatId);
    if (context.chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(context.chat)!;
    const actionType = interactionAction(context.chat.provider);
    if (!actionType) return NextResponse.json({ ok: false, error: '当前对话不支持此交互' }, { status: 400 });
    const dispatch = await dispatchAction(context.task.agent_id, {
      type: actionType,
      payload: {
        operation: 'answer-interaction',
        taskId: context.task.task_id,
        chatId: context.chat.chat_id,
        sessionId: context.chat.session_id,
        requestId,
        answers: body.answers,
        ...(context.chat.provider === 'dsh' ? { decision: body.decision } : {}),
      },
    });
    const agentBody = (dispatch.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
    const ok = dispatch.ok && agentBody.ok === true;
    if (ok && context.chat.provider === 'antigravity' && (agentBody.result as { answered?: boolean } | null)?.answered === true) {
      try {
        const { expirePendingLarkAnswerCard } = await import('@/module/lark/card-interactions');
        await expirePendingLarkAnswerCard({ chatId: context.chat.chat_id, requestId, provider: context.chat.provider });
      } catch {
        console.warn('[weacon-lark-card-worker] could not expire a pending card after its web answer');
      }
    }
    return NextResponse.json({
      ok,
      result: agentBody.result,
      error: ok ? undefined : agentBody.error,
    }, { status: dispatch.status });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
