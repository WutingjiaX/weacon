import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { requireDevboxOwner } from '@/module/agents/access';
import { dispatchAction } from '@/module/agents/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    await requireDevboxOwner(params.id, identity);
    const body = await req.json() as { name?: unknown; newName?: unknown };
    const validName = (value: unknown): value is string => typeof value === 'string'
      && Boolean(value.trim()) && value !== '.' && value !== '..' && !/[/\\\0]/.test(value);
    if (!validName(body.name) || !validName(body.newName)) {
      return NextResponse.json({ ok: false, error: '请输入有效的目录名称，不能包含路径分隔符' }, { status: 400 });
    }
    // Agent resolves the registered repo. Never accept a browser-supplied filesystem path.
    const dispatch = await dispatchAction(params.id, {
      type: 'file-write',
      payload: { operation: 'rename', repositoryName: body.name, name: body.newName },
    }, { persist: false });
    const result = dispatch.body as { ok?: boolean; error?: string; result?: { saved?: boolean } } | null;
    if (!dispatch.ok || result?.ok !== true || result.result?.saved !== true) {
      return NextResponse.json({ ok: false, error: result?.error ?? '改名结果尚未确认，请刷新仓库列表；若 Agent 不支持此操作，请先升级' }, { status: 502 });
    }
    return NextResponse.json({ ok: true, result: result.result });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: (error as { status?: number })?.status ?? 502 });
  }
}
