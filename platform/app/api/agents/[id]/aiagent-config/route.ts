import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { readAiAgentConfig, writeAiAgentConfig } from '@/module/agents/ai-agent-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

function errorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const status = message === 'DevBox 不存在' ? 404 : message.startsWith('不支持') || message.includes('格式错误') ? 400 : 502;
  return NextResponse.json({ ok: false, error: message }, { status });
}

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const provider = new URL(req.url).searchParams.get('provider') ?? '';
    return NextResponse.json({ ok: true, result: await readAiAgentConfig(user.ssoId, params.id, provider) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = (await req.json().catch(() => ({}))) as { provider?: string; key?: string; content?: unknown };
    const result = await writeAiAgentConfig(user.ssoId, params.id, body.provider ?? '', body.key ?? '', body.content);
    return NextResponse.json({ ok: true, result });
  } catch (error) {
    return errorResponse(error);
  }
}
