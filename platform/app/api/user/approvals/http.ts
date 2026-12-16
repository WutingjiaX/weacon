import { NextResponse } from 'next/server';
import { currentTeamIdentity } from '@/module/teams/http';
import { OrchestratorAccessError } from '@/module/team-digital-employees/orchestrator-access';
import { requireApprovalCenter } from '@/module/team-digital-employees/personal-approvals';

const response = (value: object, status: number) => NextResponse.json(value, {
  status, headers: { 'Cache-Control': 'private, no-store' },
});

export async function withApprover(handle: (owner: string) => Promise<{ ok: boolean }>) {
  const actor = await currentTeamIdentity();
  if (!actor) return response({ ok: false, error: '未登录' }, 401);
  try {
    await requireApprovalCenter();
    const result = await handle(actor.ssoId);
    return response(result, result.ok ? 200 : 409);
  } catch (error) {
    if (error instanceof OrchestratorAccessError) return response({ ok: false, error: error.message }, error.status);
    console.error('[personal-approvals] request failed', error instanceof Error ? error.name : 'unknown');
    return response({ ok: false, error: '审批服务暂不可用，请刷新重试' }, 503);
  }
}
