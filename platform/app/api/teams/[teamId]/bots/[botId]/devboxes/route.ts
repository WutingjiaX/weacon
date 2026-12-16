import { NextResponse } from 'next/server';
import { updateTeamBotDevboxes } from '@/module/user-bots/team-registry';
import { currentTeamIdentity, invalidTeamIdResponse, parseTeamId, unauthorizedTeamResponse } from '@/module/teams/http';

import { BotConfigError, parseExpectedConfigVersion } from '@/module/user-bots/config-errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PUT(request: Request, { params: routeParams }: { params: Promise<{ teamId: string; botId: string }> }) {
  const params = await routeParams;
  const actor = await currentTeamIdentity();
  if (!actor) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const botId = Number(params.botId);
  if (!teamId) return invalidTeamIdResponse();
  if (!Number.isSafeInteger(botId) || botId <= 0) return NextResponse.json({ ok: false, error: '无效的机器人 ID' }, { status: 400 });
  try {
    const body = await request.json() as { agentIds?: unknown; expectedConfigVersion?: unknown };
    if (!Array.isArray(body.agentIds) || !body.agentIds.every((value) => typeof value === 'string' && value.trim())) {
      throw new Error('DevBox 列表格式无效');
    }
    const bot = await updateTeamBotDevboxes({
      actor,
      expectedConfigVersion: parseExpectedConfigVersion(body.expectedConfigVersion),
      teamId,
      botId,
      agentIds: body.agentIds.map((value) => String(value).trim()),
    });
    return NextResponse.json({ ok: true, bot });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: error instanceof BotConfigError ? error.status : 400 });
  }
}
