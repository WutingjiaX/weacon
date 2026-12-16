import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { publicApiSettings, readApiSettings, updateApiSettings } from '@/module/codex-api/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'no-store' };
async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}
export async function GET() {
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try { return NextResponse.json({ ok: true, settings: publicApiSettings(await readApiSettings(user.ssoId)) }, { headers }); }
  catch { return NextResponse.json({ ok: false, error: '个人 API 配置暂不可用' }, { status: 503, headers }); }
}
export async function POST(req: Request) {
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  if (Number(req.headers.get('content-length') || 0) > 64 * 1024) return NextResponse.json({ ok: false, error: '配置过大' }, { status: 413 });
  try {
    const body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('配置无效');
    const result = await updateApiSettings(user.ssoId, body);
    return NextResponse.json({ ok: true, settings: result }, { headers });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '配置保存失败' }, { status: 400, headers });
  }
}
