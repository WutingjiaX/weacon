export interface AgentUpdateStatus {
  targetVersion: string;
  outdatedAgentIds: string[];
  outdatedCount: number;
  totalAgentCount: number;
}

function parseVersion(value: string | null | undefined): [number, number, number, string] | null {
  const match = value?.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ''];
}

/** True when an installed agent should be offered the stable target version. */
export function agentNeedsUpdate(version: string | null | undefined, targetVersion: string): boolean {
  const current = parseVersion(version);
  const target = parseVersion(targetVersion);
  if (!current || !target) return true;
  for (let index = 0; index < 3; index += 1) {
    if (current[index] !== target[index]) return current[index] < target[index];
  }
  // A prerelease is older than the matching stable release. Different prerelease
  // identifiers are conservatively treated as needing the configured target.
  if (current[3] === target[3]) return false;
  if (current[3] && !target[3]) return true;
  if (!current[3] && target[3]) return false;
  return true;
}

export function buildAgentUpdateStatus(
  targetVersion: string,
  agents: Array<{ agent_id: string; version: string | null }>,
): AgentUpdateStatus {
  const outdatedAgentIds = agents
    .filter((agent) => agentNeedsUpdate(agent.version, targetVersion))
    .map((agent) => agent.agent_id);
  return { targetVersion, outdatedAgentIds, outdatedCount: outdatedAgentIds.length, totalAgentCount: agents.length };
}
