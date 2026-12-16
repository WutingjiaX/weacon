import { NextResponse } from 'next/server';
import { createTeamBot, listTeamBots } from '@/module/user-bots/team-registry';
import { currentTeamIdentity, invalidTeamIdResponse, parseTeamId, teamActorIds, unauthorizedTeamResponse } from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ teamId: string }> }) {
  const params = await routeParams;
  const actor = await currentTeamIdentity();
  if (!actor) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    return NextResponse.json({ ok: true, bots: await listTeamBots(teamId, teamActorIds(actor)) });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 403 });
  }
}

export async function POST(request: Request, { params: routeParams }: { params: Promise<{ teamId: string }> }) {
  const params = await routeParams;
  const actor = await currentTeamIdentity();
  if (!actor) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  if (!teamId) return invalidTeamIdResponse();
  try {
    const body = await request.json() as { appId?: unknown; appSecret?: unknown };
    const appId = typeof body.appId === 'string' ? body.appId.trim() : '';
    const appSecret = typeof body.appSecret === 'string' ? body.appSecret.trim() : '';
    if (!/^cli_[A-Za-z0-9]+$/.test(appId) || appId.length > 128) throw new Error('请输入有效的飞书 App ID（cli_ 开头）');
    if (!appSecret || appSecret.length > 512) throw new Error('App Secret 不能为空且最多 512 个字符');
    const bot = await createTeamBot(actor.ssoId, teamActorIds(actor), teamId, appId, appSecret);
    return NextResponse.json({ ok: true, bot });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}
