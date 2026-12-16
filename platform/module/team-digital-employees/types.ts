import type { ChatProvider } from '../tasks/providers';

export interface DevboxOption {
  id: string;
  name: string;
  status: 'online' | 'offline';
}

export interface SharedDevbox extends DevboxOption {
  ownerName: string;
  isMine: boolean;
}

export interface TaskOption {
  id: string;
  name: string;
}

export interface TeamAgentOption {
  id: number;
  name: string;
}

export type OrchestratorInput = {
  devboxId: string;
  enabled?: boolean;
} & ({ taskId: string; provider: ChatProvider; teamAgentId: number }
  | { taskId?: never; provider?: never; teamAgentId?: never });

export interface OrchestratorConfig {
  devbox: Pick<DevboxOption, 'id' | 'name'> | null;
  task: TaskOption | null;
  provider: ChatProvider | null;
  teamAgent: TeamAgentOption | null;
  enabled?: boolean;
}

export interface DigitalEmployeeAgentOption {
  id: number;
  scope: 'personal' | 'team';
  name: string;
  description: string;
}

export interface SharedDigitalEmployeeAgent extends DigitalEmployeeAgentOption {
  ownerName: string;
  canRemove: boolean;
}

export interface DigitalEmployeeAgentShares {
  shared: SharedDigitalEmployeeAgent[];
  options: DigitalEmployeeAgentOption[];
}

export interface TeamDigitalEmployeeConfig {
  canEditOrchestrator: boolean;
  orchestrator: OrchestratorConfig | null;
  ownDevboxes: DevboxOption[];
  sharedDevboxes: SharedDevbox[];
  teamAgents: TeamAgentOption[];
  orchestratorAvailable?: boolean;
  agentShares?: DigitalEmployeeAgentShares;
}

export interface DispatchAccess {
  tasks: TaskOption[];
  allowedTaskIds: string[];
  chats: Array<{ id: string; taskId: string; name: string; allowed: boolean }>;
}
