'use client';

import { createContext, useContext } from 'react';
import type { TeamSummary } from '@/module/teams/types';
import type { ShellUser } from '../components/AppShell';
import type { AgentUpdateStatus } from '../lib/agentVersion';

export type TeamScope = { kind: 'personal' } | { kind: 'team'; teamId: number };

export interface TeamSpaceValue {
  user: ShellUser | null;
  teams: TeamSummary[];
  scope: TeamScope;
  loading: boolean;
  scopeReady?: boolean;
  selectedTeam: TeamSummary | null;
  selectScope: (scope: TeamScope) => void;
  refreshTeams: () => Promise<void>;
  acceptCreatedTeam: (team: TeamSummary) => void;
  agentUpdateStatus: AgentUpdateStatus | null;
  reportAgentUpdateStatus: (status: AgentUpdateStatus) => void;
}

export const TeamSpaceContext = createContext<TeamSpaceValue | null>(null);

export function useTeamSpace(): TeamSpaceValue {
  const value = useContext(TeamSpaceContext);
  if (!value) throw new Error('useTeamSpace must be used inside ShellLayout');
  return value;
}
