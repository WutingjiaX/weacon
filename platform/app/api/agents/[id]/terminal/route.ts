import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction, getAgent } from '@/module/agents/registry';
import { signTerminalGatewayToken } from '@/module/terminal/gateway-token';
import 'ws';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PROVIDERS = new Set(['claude-code', 'codex', 'traex', 'pi', 'dsh']);

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });

  const agent = await getAgent(params.id);
  if (!agent || agent.owner_sso_id !== identity.ssoId) {
    return NextResponse.json({ ok: false, error: '开发机不存在或无权访问' }, { status: 404 });
  }
  if (agent.device_type !== 'devbox') {
    return NextResponse.json({ ok: false, error: '本地设备暂不支持浏览器终端' }, { status: 409 });
  }

  const request = await req.json().catch(() => ({})) as { operation?: unknown; provider?: unknown; purpose?: unknown };
  const operation = request.operation ?? 'attach';
  if (operation !== 'attach' && operation !== 'restart' && operation !== 'terminate') {
    return NextResponse.json({ ok: false, error: '无效的终端操作' }, { status: 400 });
  }
  const isDevboxShell = request.purpose === 'shell';
  const provider = typeof request.provider === 'string' && PROVIDERS.has(request.provider) ? request.provider : null;
  if (!isDevboxShell && !provider) {
    return NextResponse.json({ ok: false, error: '无效的 Coding Agent' }, { status: 400 });
  }

  const taskId = isDevboxShell ? 'devbox-shell' : `devbox-setup-${provider}`;
  const dispatched = await dispatchAction(agent.agent_id, {
    type: 'terminal-ticket',
    payload: { taskId, operation, shellId: 'default', workspace: 'home' },
  }, { timeoutMs: operation === 'terminate' ? 8_000 : 180_000 });
  const body = dispatched.body as {
    result?: { ticket?: string; expiresAt?: string; generation?: number };
    error?: string;
  } | null;
  if (!dispatched.ok || !body?.result || (operation === 'attach' && !body.result.ticket)) {
    const fallbackError = isDevboxShell ? '无法连接 DevBox Shell' : '无法创建临时终端';
    const error = isDevboxShell && body?.error?.includes('invalid home workspace scope')
      ? '当前 Agent 版本不支持 DevBox Shell，请先点击 Update'
      : body?.error ?? fallbackError;
    return NextResponse.json({ ok: false, error }, { status: dispatched.status });
  }
  if (operation !== 'attach') {
    return NextResponse.json({ ok: true, running: operation !== 'terminate', generation: body.result.generation ?? 0 });
  }

  const gatewayToken = signTerminalGatewayToken({
    ...(agent.transport_mode === 'reverse-ws' ? { agentId: agent.agent_id, transport: 'reverse-ws' as const } : {}),
    agentHost: agent.ip,
    agentPort: agent.port,
    agentTicket: body.result.ticket!,
    sessionId: `${taskId}:default:${body.result.generation ?? 0}`,
    taskId,
    shellId: 'default',
    ownerSsoId: identity.ssoId,
  });
  return NextResponse.json({
    ok: true,
    endpoint: `${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}/${agent.transport_mode === 'reverse-ws' ? 'agent-channel-ws' : 'terminal-ws'}`,
    gatewayToken,
    running: true,
    generation: body.result.generation ?? 0,
    expiresAt: body.result.expiresAt,
  });
}
