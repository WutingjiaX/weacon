import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { reconnectUserBot } from '@/module/user-bots/configuration';
import { BotConfigError, parseExpectedConfigVersion } from '@/module/user-bots/config-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params: routeParams }: { params: Promise<{ botId: string }> }) {
  const params = await routeParams;
	const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
	const actor = token ? parseSession(token) : null;
	if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
	const botId = Number(params.botId);
	if (!Number.isSafeInteger(botId) || botId <= 0) return NextResponse.json({ ok: false, error: '无效的机器人 ID' }, { status: 400 });
	try {
		const text = await request.text();
		const body = text ? JSON.parse(text) as { expectedConfigVersion?: unknown } : {};
		return NextResponse.json({ ok: true, bot: await reconnectUserBot(actor, botId, parseExpectedConfigVersion(body.expectedConfigVersion)) });
	} catch (error) {
		return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: error instanceof BotConfigError ? error.status : 502 });
	}
}
