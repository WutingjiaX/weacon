import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction } from '@/module/agents/registry';
import { requireDevboxUse } from '@/module/agents/access';
import { isChatProvider } from '@/module/tasks/providers';
import { deleteUserBot, getUserBotRow, prepareUserBotDeletion, waitForUserBotWorkersIdle } from '@/module/user-bots/registry';
import { disconnectUserBotGateway } from '@/module/user-bot-gateway/runtime';
import { requireTeamBotAccess, requireTeamBotDevbox } from '@/module/user-bots/team-registry';
import { teamActorIds } from '@/module/teams/http';

import { disableUserBot, updateUserBotTarget } from '@/module/user-bots/configuration';
import { getEditableBotRow, BotConfigError, parseExpectedConfigVersion } from '@/module/user-bots/config-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

function parseBotId(value: string): number | null {
  const botId = Number(value);
  return Number.isSafeInteger(botId) && botId > 0 ? botId : null;
}

export async function DELETE(_request: Request, { params: routeParams }: { params: Promise<{ botId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const botId = parseBotId(params.botId);
  if (!botId) return NextResponse.json({ ok: false, error: '无效的机器人 ID' }, { status: 400 });
  try {
    const bot = await getUserBotRow(actor.ssoId, botId);
    if (!bot) return NextResponse.json({ ok: false, error: '机器人不存在' }, { status: 404 });
    if (bot.scope === 'team' && bot.team_id != null) await requireTeamBotAccess(bot.team_id, teamActorIds(actor), true);
    await prepareUserBotDeletion(actor.ssoId, botId);
    await disconnectUserBotGateway(botId);
    if (!await waitForUserBotWorkersIdle(botId)) {
      return NextResponse.json({ ok: false, error: '机器人正在停止已有任务，请稍后重试删除' }, { status: 409 });
    }
    await deleteUserBot(actor.ssoId, botId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function PATCH(request: Request, { params: routeParams }: { params: Promise<{ botId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const botId = parseBotId(params.botId);
    if (!botId) {
      return NextResponse.json({ ok: false, error: '无效的机器人 ID' }, { status: 400 });
    }
    const body = await request.json() as {
      expectedConfigVersion?: unknown;
      enabled?: unknown;
      agentId?: unknown;
      taskId?: unknown;
      provider?: unknown;
      systemPrompt?: unknown;
    };
    const expectedConfigVersion = parseExpectedConfigVersion(body.expectedConfigVersion);
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
    const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
    const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt.trim() : '';
    if (typeof body.enabled !== 'boolean') {
      return NextResponse.json({ ok: false, error: 'enabled 必须是 boolean' }, { status: 400 });
    }
    if (typeof body.systemPrompt !== 'string' || body.systemPrompt.length > 16_000) {
      return NextResponse.json({ ok: false, error: 'systemPrompt 必须是字符串且不能超过 16000 个字符' }, { status: 400 });
    }
    const bot = await getEditableBotRow(actor, botId);
    if (!body.enabled) {
      return NextResponse.json({ ok: true, bot: await disableUserBot(actor, botId, systemPrompt, expectedConfigVersion) });
    }
    if (!agentId || !taskId || !isChatProvider(provider)) {
      return NextResponse.json({ ok: false, error: '请完整配置 DevBox、Task 和 AI Agent' }, { status: 400 });
    }
    await requireDevboxUse(agentId, actor);
    if (bot.scope === 'team' && bot.team_id != null) await requireTeamBotDevbox(bot.team_id, agentId);
    const capability = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { timeoutMs: 20_000 });
    const result = (capability.body ?? {}) as {
      ok?: boolean;
      result?: { providers?: Record<string, { available?: boolean }> };
      error?: string;
    };
    if (!capability.ok || result.ok !== true || result.result?.providers?.[provider]?.available !== true) {
      return NextResponse.json({ ok: false, error: result.error || '所选 AI Agent 在该 DevBox 上不可用' }, { status: 409 });
    }
    const savedBot = await updateUserBotTarget({
      actor,
      expectedConfigVersion,
      botId,
      enabled: true,
      agentId,
      taskId,
      provider,
      systemPrompt,
    });
    return NextResponse.json({ ok: true, bot: savedBot });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: error instanceof BotConfigError ? error.status : 500 });
  }
}
