import { NextResponse } from 'next/server';
import { dispatchDevboxId, getDispatchSettingsOptions } from '@/module/agent-configs/dispatch-settings';
import { UserAgentConfigError } from '@/module/agent-configs/files';
import { currentTeamIdentity, parseTeamId } from '@/module/teams/http';
import { TeamError } from '@/module/teams/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const actor = await currentTeamIdentity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const selectedTeam = params.get('teamId');
  const devboxId = params.get('devboxId') ?? undefined;
  const teamId = selectedTeam === null ? undefined : parseTeamId(selectedTeam);
  if (selectedTeam !== null && !teamId) return NextResponse.json({ ok: false, error: '团队无效' }, { status: 400 });
  if (devboxId !== undefined && !dispatchDevboxId.test(devboxId)) return NextResponse.json({ ok: false, error: 'DevBox 无效' }, { status: 400 });
  try {
    const owner = teamId ? { type: 'team' as const, teamId } : { type: 'personal' as const };
    return NextResponse.json({ ok: true, ...await getDispatchSettingsOptions(actor, owner, devboxId) });
  } catch (error) {
    if (error instanceof UserAgentConfigError || error instanceof TeamError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, error: '无法加载 Agent 派发配置候选' }, { status: 500 });
  }
}
