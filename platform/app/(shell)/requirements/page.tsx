import RequirementsView from '../../requirements-view';
import { currentTeamIdentity, teamActorIds } from '@/module/teams/http';
import { resolveRequirementForTask } from '@/module/teams';

export const dynamic = 'force-dynamic';

export default async function RequirementsPage({ searchParams: queryParams }: { searchParams: Promise<{ requirement?: string }> }) {
  const searchParams = await queryParams;
  const id = Number(searchParams.requirement);
  if (!searchParams.requirement) return <RequirementsView />;
  const identity = await currentTeamIdentity();
  if (!identity || !Number.isSafeInteger(id) || id <= 0) return <RequirementsView initialLinkError="需求链接无效或尚未登录" />;
  try {
    const requirement = await resolveRequirementForTask(id, teamActorIds(identity));
    return <RequirementsView initialRequirementId={id} initialRequirementTeamId={requirement.team_id} />;
  } catch {
    return <RequirementsView initialLinkError="需求不存在、已删除或无权访问，请检查链接或稍后重试。" />;
  }
}
