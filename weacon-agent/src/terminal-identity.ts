import crypto from 'node:crypto';

export function validateTerminalShellId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error('terminal-ticket: invalid shellId');
  return value;
}

export function terminalSessionName(taskHash: string, shellIdValue: string): string {
  const shellId = validateTerminalShellId(shellIdValue);
  if (shellId === 'default') return `weacon-task-${taskHash}`;
  const shellHash = crypto.createHash('sha256').update(shellId).digest('hex').slice(0, 12);
  return `weacon-task-${taskHash}-${shellHash}`;
}
