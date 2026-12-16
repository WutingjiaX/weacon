import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { updateUserBotHelpText } from '@/module/user-bots/configuration';
import { getEditableBotRow, BotConfigError, parseExpectedConfigVersion } from '@/module/user-bots/config-access';
import { parseWorktreeWelcomeActions } from '@/module/user-bots/worktree-welcome';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PUT(request: Request, { params: routeParams }: { params: Promise<{ botId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token ? parseSession(token) : null;
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const botId = Number(params.botId);
    const body = await request.json() as { helpText?: unknown; helpActions?: unknown; expectedConfigVersion?: unknown };
    if (!Number.isSafeInteger(botId) || botId <= 0) throw new Error('无效的机器人 ID');
    await getEditableBotRow(actor, botId);
    if (typeof body.helpText !== 'string' || body.helpText.length > 16_000) {
      throw new Error('帮助文案必须是字符串且不能超过 16000 个字符');
    }
    const helpActions = Object.prototype.hasOwnProperty.call(body, 'helpActions')
      ? parseWorktreeWelcomeActions(body.helpActions)
      : undefined;
    const bot = await updateUserBotHelpText(actor, botId, body.helpText.trim(), helpActions, parseExpectedConfigVersion(body.expectedConfigVersion));
    return NextResponse.json({ ok: true, bot });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: error instanceof BotConfigError ? error.status : 400 });
  }
}
