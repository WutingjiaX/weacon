import type { ChatProvider } from '../tasks/providers';
import type { TeamRole } from '../teams/types';
import type { UserAgentConfig } from './files';

export type AgentConfigScope = 'personal' | 'team';
export function canManageTeamAgent(role?: TeamRole | null): boolean {
  return role === 'admin' || role === 'member';
}

export interface AgentRepositoryTemplate { id: number; teamId: number; name?: string }
export interface AgentDevboxGrant { id: string; taskId: string; status: string }
export interface AgentBoundWorkspace { devboxId: string; taskId: string }
export function sameBoundWorkspace(a?: AgentBoundWorkspace | null, b?: AgentBoundWorkspace | null): boolean {
  return a?.devboxId === b?.devboxId && a?.taskId === b?.taskId;
}
export interface AgentConfig extends UserAgentConfig {
  scope: AgentConfigScope;
  type: AgentConfigScope;
  globalId: number;
  defaultProvider: ChatProvider;
  description?: string;
  unifiedVersion: string;
  capabilities?: { canEdit: boolean; canDelete: boolean; canShare: boolean; canBind: boolean };
  version: string;
  teamId?: number;
  revision?: number;
  createdBy?: string;
  updatedBy?: string;
  repositoryTemplate?: AgentRepositoryTemplate | null;
  agentOnlyDevboxes?: AgentDevboxGrant[];
  devboxIds?: string[];
  boundWorkspace?: AgentBoundWorkspace | null;
  sourceSnapshot?: { id: number; name: string; version: string; type?: AgentConfigScope; protocolVersion?: number } | null;
}
export type AgentConfigSummary = Pick<AgentConfig,
  'id' | 'scope' | 'teamId' | 'name' | 'description' | 'defaultProvider' | 'updatedAt' | 'updatedBy' | 'revision' | 'readonly' | 'sourceName'>;

export interface AgentConfigConversation {
  chatId: string;
  sessionId: string | null;
  taskId: string;
  taskName: string;
  ownerId: string;
  ownerName: string;
  ownerAvatar: string | null;
  provider: ChatProvider;
  title: string | null;
  repos: string[];
  source?: 'bot';
}

export type AgentConfigConversationItem = (AgentConfigConversation & { activationId?: string }) | {
  activationId: string;
  chatId: null;
  ownerId: string;
  ownerName: string;
  ownerAvatar: string | null;
  provider: ChatProvider;
  title: string;
  registration: 'pending_native' | 'failed';
  registrationCode: string | null;
};

export interface AgentConfigInput {
  operation: string;
  scope?: unknown;
  teamId?: unknown;
  id?: unknown;
  name?: unknown;
  defaultProvider?: unknown;
  description?: unknown;
  repositoryTemplate?: unknown;
  devboxIds?: unknown;
  boundWorkspace?: unknown;
  agentsMd?: unknown;
  skills?: unknown;
  files?: unknown;
  expectedVersion?: unknown;
  expectedUpdatedAt?: unknown;
  requestId?: unknown;
  sourceId?: unknown;
  sourceVersion?: unknown;
  shareToken?: unknown;
  mode?: unknown;
  botId?: unknown;
  expectedConfigVersion?: unknown;
}
