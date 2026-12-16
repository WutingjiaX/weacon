import type { TeamMember, TeamRole } from '../teams/types';

export interface AdminUser {
  id: number;
  sso_id: string;
  name: string | null;
  email: string | null;
  username: string | null;
  avatar: string | null;
  created_at: string;
  updated_at: string;
  task_count: number;
  chat_count: number;
  repo_count: number;
  agent_count: number;
  requirement_count: number;
  team_count: number;
}

/** Aggregate-only view of a user's activity. No content or resource identifiers may be added here. */
export interface AdminUserStats {
  task_count: number;
  chat_count: number;
  repo_count: number;
  agent_count: number;
  requirement_count: number;
  team_count: number;
}

export interface AdminTeamSummary {
  id: number;
  name: string;
  description: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  member_count: number;
  admin_count: number;
}

export interface AdminTeamDetail {
  team: AdminTeamSummary;
  members: TeamMember[];
}

export interface AdminOverview {
  users: AdminUser[];
  teams: AdminTeamSummary[];
}

export interface AgentRelease {
  channel: 'stable';
  target_version: string;
  updated_by_sso_id: string;
  created_at: string;
  updated_at: string;
}

export interface AdminUserInput {
  email: string;
  name?: string | null;
  username?: string | null;
  avatar?: string | null;
}

export interface AdminTeamInput {
  name: string;
  description?: string | null;
  ownerUserId: string;
}

export interface AdminMemberInput {
  userIds: string[];
  role?: TeamRole;
}
