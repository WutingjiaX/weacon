'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTeamSpace } from '../(shell)/TeamSpaceContext';
import { teamBotLinkFromParams } from '@/module/user-bots/deep-link';

export interface TeamBotLink { teamId: number; botId: number }

/** Restore a server-authorized link once, after the shell restores its persisted choice. */
export function useTeamBotLink(enabled: boolean, initialLink?: TeamBotLink, initialLinkError?: string) {
  const teamSpace = useTeamSpace();
  const router = useRouter();
  const params = useSearchParams();
  const query = params.toString();
  const routeLink = enabled ? teamBotLinkFromParams(params) : null;
  const link = routeLink && initialLink?.teamId === routeLink.teamId && initialLink.botId === routeLink.botId
    ? initialLink : undefined;
  const key = link ? `${link.teamId}:${link.botId}` : '';
  const [resolution, setResolution] = useState({ key: '', ready: false, error: '' });
  const attemptedRef = useRef('');
  const routeKeyRef = useRef('');
  const teamId = teamSpace.scope.kind === 'team' ? teamSpace.scope.teamId : null;
  const resolved = !!key && resolution.key === key && resolution.ready;
  const leaving = resolved && teamId !== link?.teamId;
  const error = (enabled && params.has('team') ? initialLinkError : undefined)
    || (resolution.key === key ? resolution.error : '');
  const waiting = enabled && !error && params.has('team') && (!link || !resolved || leaving);

  useEffect(() => {
    if (routeKeyRef.current !== key) { routeKeyRef.current = key; attemptedRef.current = ''; }
    if (!key && resolution.key) setResolution({ key: '', ready: false, error: '' });
    if (!link || error || teamSpace.scopeReady !== true || teamSpace.loading) return;
    if (leaving) {
      // An explicit later team choice wins over the already-consumed URL.
      const next = new URLSearchParams(query);
      next.delete('team'); next.delete('bot');
      router.replace(`/team-bots${next.size ? `?${next}` : ''}`, { scroll: false });
      return;
    }
    if (resolved) return;
    const team = teamSpace.teams.find((item) => item.id === link.teamId && !item.archived_at);
    if (!team) {
      setResolution({ key, ready: false, error: '目标团队当前不可用，请刷新重试或联系团队管理员。' });
    } else if (teamId === link.teamId && teamSpace.selectedTeam?.id === link.teamId) {
      setResolution({ key, ready: true, error: '' });
    } else if (attemptedRef.current !== key) {
      attemptedRef.current = key;
      teamSpace.selectScope({ kind: 'team', teamId: link.teamId });
    }
  }, [link, key, resolution.key, error, leaving, resolved, query, router, teamId, teamSpace.scopeReady,
    teamSpace.loading, teamSpace.teams, teamSpace.selectedTeam?.id, teamSpace.selectScope]);

  return { waitingForLink: waiting, linkError: error, linkedBotId: link && !leaving ? link.botId : undefined };
}
