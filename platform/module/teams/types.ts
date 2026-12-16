export type TeamRole = 'admin' | 'member' | 'observer';

export interface TeamSummary {
  id: number;
  name: string;
  description: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  my_role: TeamRole;
  member_count: number;
}

export interface TeamMember {
  id: number;
  team_id: number;
  user_id: string;
  role: TeamRole;
  joined_at: string;
  name: string | null;
  email: string | null;
  username: string | null;
  avatar: string | null;
}

export interface TeamDetail {
  team: TeamSummary;
  members: TeamMember[];
}

export interface TeamUserOption {
  sso_id: string;
  name: string | null;
  email: string | null;
  username: string | null;
  avatar: string | null;
}

export interface RequirementSummary {
  id: number;
  /** Included by the requirements list; counts both requirement and task chats. */
  chat_count?: number;
  has_running_chat?: number | boolean;
  team_id: number;
  owner_sso_id: string;
  name: string;
  description: string | null;
  association_values: Record<string, string>;
  feishu_chat_id: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_username: string | null;
  owner_avatar: string | null;
  meego_source: import('../meego').MeegoRequirementSource | null;
}

export interface RequirementChatSummary {
  can_continue?: boolean;
  status: import('../tasks/chat-status').ChatStatus | null;
  chat_id: string;
  task_id: string;
  title: string | null;
  provider: 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh' | 'antigravity';
  chat_kind: 'task-chat' | 'feature-chat' | 'agent-chat';
  session_id: string | null;
  settings_json: import('../tasks/registry').ChatSettings | null;
  running: number | boolean;
  run_state: 'idle' | 'running' | 'stale';
  created_at: string;
  inquiry_source_sso_id: string | null;
  inquiry_source_name: string | null;
  inquiry_source_email: string | null;
  inquiry_source_avatar: string | null;
  inquiry_target_sso_id: string | null;
  inquiry_target_name: string | null;
  inquiry_target_email: string | null;
  inquiry_target_avatar: string | null;
}

export interface RequirementTaskSummary {
  task_id: string;
  requirement_id: number;
  agent_id: string;
  owner_sso_id: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_username: string | null;
  owner_avatar: string | null;
  name: string;
  description: string | null;
  repos: Array<{ name: string; branch: string }>;
  status: string;
  workspace_kind: 'task' | 'feature';
  created_at: string;
  chats: RequirementChatSummary[];
}

// Orca only participates in the requirement board and its read-only sidebar.
// Native Task trees and session transfer retain their narrower provider contract.
export type RequirementViewChat = RequirementChatSummary | (
  Omit<RequirementChatSummary, 'provider' | 'chat_kind'> & {
    provider: 'orca';
    chat_kind: 'orca-chat';
    orca: { status: import('../orca/types').OrcaStatus; revision: string };
  }
);
export interface RequirementViewTask extends Omit<RequirementTaskSummary, 'chats' | 'workspace_kind'> {
  workspace_kind: RequirementTaskSummary['workspace_kind'] | 'orca';
  chats: RequirementViewChat[];
}
