export type ConnectionType = 'ws' | 'devbox' | 'cloud-ide' | 'local';

export function bindingDeviceType(connectionType: ConnectionType): 'devbox' | 'local' {
  return connectionType === 'local' ? 'local' : 'devbox';
}

export function buildDevboxBindCommand(input: {
  connectionType: ConnectionType;
  modalKind: 'add' | 'reconnect';
  platformUrl: string;
  agentVersion: string;
  auth: string;
}): string {
  const { connectionType, platformUrl, auth } = input;
  const flags = connectionType === 'local' || connectionType === 'ws' ? ' --ws'
    : connectionType === 'cloud-ide' ? ' --port 41888 --cloud-ide' : '';
  // The third line is a separate, masked copy target. Never interpolate a key in shell code.
  const url = "'" + platformUrl.replaceAll("'", "'\\''") + "'";
  const build = 'pnpm install --frozen-lockfile && pnpm run build:agent';
  const start = 'pnpm run cli start -b ' + url + flags + ' --prompt-auth';
  return [build, start, auth].join('\n');
}
