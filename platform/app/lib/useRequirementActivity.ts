'use client';

import { useCallback, useMemo, type Dispatch, type SetStateAction } from 'react';
import type { RequirementSummary } from '@/module/teams/types';
import { teamApi } from './teamApi';
import { useKeyedPollingRefresh } from './useKeyedPollingRefresh';

/** One team-scoped summary poll includes collapsed requirements without loading their chats. */
export function useRequirementActivity(
  teamId: number | null,
  enabled: boolean,
  setRequirements: Dispatch<SetStateAction<RequirementSummary[]>>,
) {
  const countVersions = useMemo(() => new Map<number, number>(), [teamId]);
  useKeyedPollingRefresh(teamId && enabled ? [String(teamId)] : [], async (key, signal) => {
    const requestedCountVersions = new Map(countVersions);
    const summaries = await teamApi.listRequirements(Number(key), signal);
    if (signal.aborted) return;
    const byId = new Map(summaries.map((item) => [item.id, item]));
    setRequirements((current) => current.map((item) => {
      const summary = byId.get(item.id);
      return summary && item.team_id === Number(key)
        ? { ...item,
          chat_count: countVersions.get(item.id) === requestedCountVersions.get(item.id) ? summary.chat_count : item.chat_count,
          has_running_chat: summary.has_running_chat }
        : item;
    }));
  });
  // Detail reads after a mutation supersede counts from any earlier summary request.
  return useCallback((requirementId: number, chatCount: number) => {
    countVersions.set(requirementId, (countVersions.get(requirementId) ?? 0) + 1);
    setRequirements((current) => current.map((item) => item.id === requirementId && item.team_id === teamId
      ? { ...item, chat_count: chatCount } : item));
  }, [countVersions, setRequirements, teamId]);
}
