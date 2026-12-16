import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { createUserBot, listUserBots } from '@/module/user-bots/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

export async function GET() {
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    return NextResponse.json({ ok: true, bots: await listUserBots(actor.ssoId) });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await request.json() as { appId?: unknown; appSecret?: unknown };
    const appId = typeof body.appId === 'string' ? body.appId.trim() : '';
    const appSecret = typeof body.appSecret === 'string' ? body.appSecret.trim() : '';
    if (!/^cli_[A-Za-z0-9]+$/.test(appId) || appId.length > 128) {
      return NextResponse.json({ ok: false, error: '请输入有效的飞书 App ID（cli_ 开头）' }, { status: 400 });
    }
    if (!appSecret || appSecret.length > 512) {
      return NextResponse.json({ ok: false, error: 'App Secret 不能为空且最多 512 个字符' }, { status: 400 });
    }
    return NextResponse.json({ ok: true, bot: await createUserBot(actor.ssoId, appId, appSecret) });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 502 });
  }
}
