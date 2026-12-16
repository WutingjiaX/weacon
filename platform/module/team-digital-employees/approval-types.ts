export type Decision = 'approve' | 'reject';
export type ApprovalStatus = 'notifying' | 'pending' | 'approved' | 'sent' | 'rejected' | 'expired' | 'failed';
export type Failure = 'authorization_changed' | 'notification_failed' | 'dispatch_failed';

/** Only display fields survive removal of the instruction and grant. */
export interface ApprovalDisplay {
  workspace: 'orca' | 'chat' | 'new' | 'reuse' | 'bound' | 'unknown';
  orcaContinuation?: boolean;
  approvedByDevboxOwner?: boolean;
  agentName?: string;
  agentScope?: 'personal' | 'team';
  requirementId?: number;
  requirementName?: string;
  otherTeamVisible?: boolean;
  taskName?: string;
  deviceName?: string;
  chatTitle?: string;
}

export interface ApprovalItem {
  id: string;
  team: string;
  account: string;
  agentId: number | null;
  display: ApprovalDisplay;
  status: ApprovalStatus;
  decision: Decision | null;
  channel: 'web' | 'lark' | null;
  failure: Failure | null;
  createdAt: number;
  expiresAt: number;
  recordedAt: number | null;
}

export interface ApprovalDetail extends ApprovalItem {
  text?: string;
  legacyTarget?: string;
  taskId?: string;
  devboxId?: string;
  chatId?: string;
  linkedRequirementId?: number;
  unavailable?: string;
  orcaStatus?: string;
  dispatch?: 'preparing' | 'queued' | 'accepted' | 'failed' | 'unknown' | 'cancelled';
  execution?: 'running' | 'succeeded' | 'failed' | 'cancelled';
  workspaceUnavailable?: boolean;
}

export interface ApprovalList {
  items: ApprovalItem[];
  nextCursor: string | null;
}
