import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import { DevboxAccessError, requireDevboxUse } from '@/module/agents/access';
import { getTaskForViewer } from '@/module/tasks/registry';
import { signTerminalGatewayToken } from '@/module/terminal/gateway-token';
import 'ws';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });

  const task = await getTaskForViewer(identity.ssoId, params.taskId);
  if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
  if (task.workspace_kind === 'local') return (await import('@/module/local-chats/access')).localReadOnlyResponse(task)!;
  const agent = await requireDevboxUse(task.agent_id, identity).catch((error: unknown) => {
    if (error instanceof DevboxAccessError) return null;
    throw error;
  });
  if (!agent) return NextResponse.json({ ok: false, error: 'DevBox 不存在或无权使用' }, { status: 403 });
  if (agent.device_type !== 'devbox') {
    return NextResponse.json({ ok: false, error: '本地设备暂不支持浏览器终端' }, { status: 409 });
  }

  const request = await req.json().catch(() => ({})) as { operation?: unknown; shellId?: unknown; name?: unknown };
  if (
    request.operation !== undefined
    && request.operation !== 'list'
    && request.operation !== 'create'
    && request.operation !== 'rename'
    && request.operation !== 'attach'
    && request.operation !== 'restart'
    && request.operation !== 'terminate'
    && request.operation !== 'status'
  ) {
    return NextResponse.json({ ok: false, error: '无效的终端操作' }, { status: 400 });
  }
  if (request.shellId !== undefined && (typeof request.shellId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request.shellId))) {
    return NextResponse.json({ ok: false, error: '无效的 Shell ID' }, { status: 400 });
  }
  if (request.name !== undefined && (typeof request.name !== 'string' || !request.name.trim() || request.name.trim().length > 40)) {
    return NextResponse.json({ ok: false, error: 'Shell 名称长度必须为 1–40 个字符' }, { status: 400 });
  }
  const operation = request.operation ?? 'attach';
  const shellId = typeof request.shellId === 'string' ? request.shellId : 'default';
  const dispatched = await dispatchAction(
    agent.agent_id,
    {
      type: 'terminal-ticket',
      payload: { taskId: task.task_id, operation, shellId, ...(typeof request.name === 'string' ? { name: request.name.trim() } : {}) },
    },
    { timeoutMs: operation === 'attach' || operation === 'create' || operation === 'restart' ? 180_000 : 8_000 },
  );
  const body = dispatched.body as {
    result?: { ticket?: string; taskId?: string; shellId?: string; name?: string; expiresAt?: string; running?: boolean; generation?: number; shells?: unknown[] };
    error?: string;
  } | null;
  if (!dispatched.ok || !body?.result || (operation === 'attach' && !body.result.ticket)) {
    const error = body?.error ?? '无法创建终端会话';
    return NextResponse.json({ ok: false, error }, { status: dispatched.status });
  }
  if (operation !== 'attach') {
    return NextResponse.json({
      ok: true,
      shellId: body.result.shellId,
      name: body.result.name,
      shells: body.result.shells,
      running: body.result.running === true,
      generation: body.result.generation ?? 0,
    });
  }
  const agentTicket = body.result.ticket;
  if (!agentTicket) return NextResponse.json({ ok: false, error: '无法创建终端票据' }, { status: 502 });
  const gatewayToken = signTerminalGatewayToken({
    ...(agent.transport_mode === 'reverse-ws' ? { agentId: agent.agent_id, transport: 'reverse-ws' as const } : {}),
    agentHost: agent.ip,
    agentPort: agent.port,
    agentTicket,
    sessionId: `${task.task_id}:${body.result.shellId ?? shellId}:${body.result.generation ?? 0}`,
    taskId: task.task_id,
    shellId: body.result.shellId ?? shellId,
    ownerSsoId: identity.ssoId,
  });
  return NextResponse.json({
    ok: true,
    endpoint: `${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}/${agent.transport_mode === 'reverse-ws' ? 'agent-channel-ws' : 'terminal-ws'}`,
    gatewayToken,
    shellId: body.result.shellId ?? shellId,
    running: true,
    generation: body.result.generation ?? 0,
    expiresAt: body.result.expiresAt,
  });
}
