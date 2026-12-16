import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import type { Command } from 'commander';

const AGENT_COMMANDS = ['download-session', 'plugin', 'schedule', 'agent-config'];

export function isAgentCommand(name: string | undefined): boolean {
  return name !== undefined && AGENT_COMMANDS.includes(name);
}

/** Help advertises legacy entries; their arguments are parsed only by the Agent. */
export function registerAgentCommands(program: Command): void {
  for (const name of AGENT_COMMANDS) {
    program.command(`${name} [args...]`).description(`compatibility entry for weacon-agent ${name}`);
  }
}

/** No shell, lifecycle action, configuration lookup or package installation. */
export async function forwardAgentCommand(args: string[]): Promise<void> {
  process.exitCode = await new Promise<number>((resolve, reject) => {
    // Keep the child referenced and wait for it, but isolate POSIX terminal signals:
    // otherwise Ctrl+C reaches it both from the foreground group and from us.
    const separateGroup = process.platform !== 'win32';
    const child = spawn('weacon-agent', args, { stdio: 'inherit', detached: separateGroup });
    const forward = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (separateGroup) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    const interrupt = () => forward('SIGINT');
    const terminate = () => forward('SIGTERM');
    const hangup = () => forward('SIGHUP');
    const cleanup = () => {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', terminate);
      process.removeListener('SIGHUP', hangup);
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    process.on('SIGHUP', hangup);
    child.once('error', (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(new Error(error.code === 'ENOENT'
        ? 'weacon-agent is not installed; install weacon-agent before using business commands'
        : error.message));
    });
    child.once('close', (code, signal) => {
      cleanup();
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}
