import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { queryOneWeaconRow } from '@/module/rds';
import { parseSession, SESSION_COOKIE_NAME } from '@/module/auth';
import { teamActorIds } from '@/module/teams/http';

export const dynamic = 'force-dynamic';

export default async function BotConfigRedirectPage({ searchParams: queryParams }: { searchParams: Promise<{ bot?: string }> }) {
  const searchParams = await queryParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token ? parseSession(token) : null;
  if (!actor) redirect('/login');
  const botId = Number(searchParams.bot);
  if (!Number.isSafeInteger(botId) || botId <= 0) redirect('/bots');
  const actorIds = teamActorIds(actor);
  const bot = await queryOneWeaconRow<{ scope: string }>(
    `SELECT bot.scope FROM weacon_user_bots bot WHERE bot.id = ? AND (
      (bot.scope = 'user' AND bot.owner_sso_id = ?) OR
      (bot.scope = 'team' AND EXISTS (SELECT 1 FROM weacon_team_members member
        WHERE member.team_id = bot.team_id AND member.user_id IN (?, ?))))`,
    [botId, actor.ssoId, actorIds[0] ?? '', actorIds[1] ?? actorIds[0] ?? ''],
  );
  const pathname = bot?.scope === 'team' ? '/team-bots' : '/bots';
  redirect(`${pathname}?bot=${botId}`);
}
