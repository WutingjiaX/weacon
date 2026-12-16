import type { TaskChatRow, TaskRow } from '../tasks/registry';
import type { ChatProvider } from '../tasks/providers';

export type LocalProvider = ChatProvider;
export type BranchKind = 'branch' | 'non_git' | 'detached' | 'unknown';
export type LocalRuntimeState = 'running' | 'idle' | 'ended' | 'unknown';

export interface LocalChatEvent {
  protocolVersion: 1;
  eventId: string;
  agentId: string;
  provider: LocalProvider;
  sessionId: string;
  providerHomeKey: string;
  locatorId: string;
  cwd: string;
  branchName: string;
  branchKind: BranchKind;
  branchKey?: string;
  eventType: 'session-start' | 'prompt' | 'stop' | 'session-end' | 'native-update';
  sequence: number;
  observedAt: string;
  firstQuery?: string;
  runtimeState?: LocalRuntimeState;
  desktopRequestId?: string;
  completion?: { id: string; answer: string };
}

export interface LocalChatBinding {
  chat_id: string;
  task_id: string;
  folder_id: string;
  desktop_mounted?: number;
  agent_id: string;
  owner_sso_id: string;
  provider: LocalProvider;
  provider_home_key: string;
  native_session_id: string;
  locator_id: string;
  initial_cwd: string;
  latest_cwd: string;
  initial_branch: string;
  latest_branch: string;
  binding_generation: string;
  last_sequence: number;
  runtime_state: LocalRuntimeState;
  hidden_at: string | null;
  last_seen_at: string;
}

export interface LocalSessionLocator {
  locatorId: string;
  providerHomeKey: string;
  sessionId: string;
}

export interface LocalChatReceipt {
  folderId: string | null;
  taskId: string;
  chatId: string;
  created: boolean;
  duplicate: boolean;
  hidden: boolean;
}

export interface LocalTaskNode {
  task: TaskRow;
  branchKind: BranchKind;
  branchName: string;
  chats: TaskChatRow[];
}

export interface LocalFolderNode {
  folderId: string;
  agentId: string;
  agentName: string;
  name: string;
  cwdAbsolute: string;
  archivedAt?: string | null;
  archiveSupported?: boolean;
  tasks: LocalTaskNode[];
}

export interface LocalTreePage {
  folders: LocalFolderNode[];
  nextCursor: string | null;
}

export type LocalFolderSummary = Omit<LocalFolderNode, 'tasks'>;
export type LocalBranchSummary = Omit<LocalTaskNode, 'chats'> & { chatCount: number };
export interface LocalTreeLayerPage<T> {
  items: T[];
  nextCursor: string | null;
}

/** Owner-visible ancestors of a local Chat; contains no Agent-local locator. */
export interface LocalChatTreePath {
  archived?: boolean;
  agentId: string;
  folderId: string;
  taskId: string;
  chatId: string;
}
