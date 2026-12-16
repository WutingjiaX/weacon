import { NextResponse } from 'next/server';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';
import {
  getUserBotGlobalSystemPrompt,
  USER_BOT_GLOBAL_SYSTEM_PROMPT_MAX_LENGTH,
  updateUserBotGlobalSystemPrompt,
} from '@/module/user-bots/global-system-prompt';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await requireSuperAdmin();
    return NextResponse.json({ ok: true, systemPrompt: await getUserBotGlobalSystemPrompt() });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}

export async function PUT(req: Request) {
  try {
    const actor = await requireSuperAdmin();
    const body = await req.json() as { systemPrompt?: unknown };
    if (typeof body.systemPrompt !== 'string') {
      return NextResponse.json({ ok: false, error: 'systemPrompt 必须是字符串' }, { status: 400 });
    }
    const systemPrompt = body.systemPrompt.trim();
    if (!systemPrompt) {
      return NextResponse.json({ ok: false, error: 'systemPrompt 不能为空' }, { status: 400 });
    }
    if ([...systemPrompt].length > USER_BOT_GLOBAL_SYSTEM_PROMPT_MAX_LENGTH) {
      return NextResponse.json({
        ok: false,
        error: `systemPrompt 不能超过 ${USER_BOT_GLOBAL_SYSTEM_PROMPT_MAX_LENGTH} 个字符`,
      }, { status: 400 });
    }
    return NextResponse.json({
      ok: true,
      systemPrompt: await updateUserBotGlobalSystemPrompt(systemPrompt, actor.ssoId),
    });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
