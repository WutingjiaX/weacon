/** Canonical positive decimal IDs only; repeated query parameters are rejected. */
export function parseTeamBotLink(team: unknown, bot: unknown): { teamId: number; botId: number } | null {
  const positiveId = (value: unknown): number | null => {
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
    const id = Number(value);
    return Number.isSafeInteger(id) ? id : null;
  };
  const teamId = positiveId(team), botId = positiveId(bot);
  return teamId && botId ? { teamId, botId } : null;
}

export function teamBotLinkFromParams(params: Pick<URLSearchParams, 'getAll'>) {
  const teams = params.getAll('team'), bots = params.getAll('bot');
  return parseTeamBotLink(teams.length === 1 ? teams[0] : null, bots.length === 1 ? bots[0] : null);
}
