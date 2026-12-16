import BotsView from '../../bots-view';
import { currentTeamIdentity, teamActorIds } from '@/module/teams/http';
import { requireTeamBotAccess } from '@/module/user-bots/team-access';
import { parseTeamBotLink } from '@/module/user-bots/deep-link';
import { queryOneWeaconRow } from '@/module/rds';
import { ensureWeaconSchema } from '@/module/rds/schema';

export const dynamic = 'force-dynamic';

export default async function TeamBotsPage({ searchParams: queryParams }: { searchParams: Promise<{ team?: string | string[]; bot?: string | string[] }> }) {
  const searchParams = await queryParams;
  if (searchParams.team === undefined) return <BotsView scope="team" />;
  const link = parseTeamBotLink(searchParams.team, searchParams.bot);
  const identity = await currentTeamIdentity();
  if (!link || !identity) return <BotsView scope="team" initialLinkError="机器人链接无效或尚未登录。" />;
  try {
    await ensureWeaconSchema();
    await requireTeamBotAccess(link.teamId, teamActorIds(identity), false);
    const bot = await queryOneWeaconRow<{ id: number }>(
      "SELECT id FROM weacon_user_bots WHERE id = ? AND scope = 'team' AND team_id = ?",
      [link.botId, link.teamId],
    );
    if (!bot) throw new Error('bot-not-found');
    return <BotsView scope="team" initialLink={link} />;
  } catch {
    return <BotsView scope="team" initialLinkError="机器人不存在、所属团队已归档或无权访问，请检查链接或稍后重试。" />;
  }
}
