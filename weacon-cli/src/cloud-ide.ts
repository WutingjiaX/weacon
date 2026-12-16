/** A host may opt in to an existing SSH wrapper for forwarded workspaces. */
export function withCloudIdeEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  cloudIde: boolean,
): NodeJS.ProcessEnv {
  const wrapper = cloudIde && baseEnvironment.WEACON_CLOUD_GIT_SSH_COMMAND;
  return { ...baseEnvironment, ...(wrapper ? { WEACON_GIT_SSH_COMMAND: wrapper } : {}) };
}
