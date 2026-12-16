import type { ApprovalInput } from './orchestrator-approvals';
import type { ApprovalDisplay } from './approval-types';

// Existing Task visibility is presentation metadata, never a grant to the caller.
// Only expose a requirement name/link after verifying membership in the dispatch team.
export type TaskRequirement = { id: number; name?: string };

export function approvalDisplay(input: ApprovalInput): ApprovalDisplay {
  const linked = input.taskRequirement;
  const visibility = linked ? linked.name !== undefined
    ? { requirementId: linked.id, requirementName: linked.name } : { otherTeamVisible: true } : {};
  if (input.kind === 'orca') {
    return { workspace: 'orca', agentName: input.botName, deviceName: input.deviceName,
      orcaContinuation: !!input.grant.previous, ...visibility };
  }
  if (input.kind !== 'agent') {
    return { workspace: 'chat', deviceName: input.deviceName, taskName: input.taskName, chatTitle: input.chatTitle, ...visibility };
  }
  const info = input.cardContext;
  return {
    workspace: input.grant.workspace ? 'reuse' : info?.boundWorkspace ? 'bound' : info ? 'new' : 'unknown',
    ...(input.grant.approvalDevice ? { approvedByDevboxOwner: true } : {}),
    agentScope: info?.agentScope, agentName: info?.agentName,
    ...(input.grant.requirementId
      ? { requirementId: input.grant.requirementId, requirementName: info?.requirementName } : visibility),
    deviceName: info?.deviceName, taskName: info?.taskName,
  };
}
