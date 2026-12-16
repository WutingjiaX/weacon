import type { TopicAutoReplyConfig } from '@/module/user-bots/topic-auto-reply';
import type { PlatformButtonStyle } from '@/module/user-bots/platform-button-style';

export type { ChatProvider as Provider } from '@/module/tasks/providers';
import type { ChatProvider as Provider } from '@/module/tasks/providers';
export type GroupReplyMode = 'update_card' | 'replace_with_new_card';
export type WorktreeWelcomeActionType = 'new_chat' | 'url' | 'webhook';
export interface WorktreeWelcomeAction { type: WorktreeWelcomeActionType; label: string; value: string }

export interface UserBot extends TopicAutoReplyConfig {
  id: number;
  scope: 'user' | 'team';
  teamId: number | null;
  ownerSsoId: string;
  devboxIds: string[];
  configVersion: number;
  canEditConfig?: boolean;
  appId: string;
  name: string;
  avatarUrl: string | null;
  description: string;
  appSecretMasked: string;
  metadataError: string | null;
  conversationEnabled: boolean;
  agentId: string | null;
  taskId: string | null;
  provider: Provider | null;
  worktreeAgentId: string | null;
  worktreeProvider: Provider | null;
  worktreeAgentConfigId: number | null;
  worktreeTeamAgentConfigId?: number | null;
  repositoryTemplateId: number | null;
  repositoryTemplateName: string | null;
  allowGroupMentionsFromOthers: boolean;
  allowCrossTeamGroupMentions: boolean;
  groupReplyMode: GroupReplyMode;
  groupPlatformButtonStyle: PlatformButtonStyle;
  systemPrompt: string;
  helpText: string;
  helpActions: WorktreeWelcomeAction[];
  worktreeWelcomeText: string;
  worktreeWelcomeActions: WorktreeWelcomeAction[];
  connectionStatus: string;
  connectionError: string | null;
  lastEventAt: string | null;
}
