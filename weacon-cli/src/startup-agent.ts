import { ensureAgentTargetVersion } from './npm.js';

type EnsureAgentTarget = typeof ensureAgentTargetVersion;

export function agentVersionArgs(agentVersion?: string): string[] {
  return agentVersion ? ['--agent-version', agentVersion] : [];
}

export async function prepareStartupAgent(
  agentVersion?: string,
  ensureTarget: EnsureAgentTarget = ensureAgentTargetVersion,
): Promise<'targeted' | 'installed'> {
  if (!agentVersion) return 'installed';
  await ensureTarget(agentVersion);
  return 'targeted';
}
