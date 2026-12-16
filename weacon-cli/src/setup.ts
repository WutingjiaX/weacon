import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setupDsh } from './dsh-setup.js';

const providers = new Map([
  ['claude-code', '@anthropic-ai/claude-code'],
  ['codex', '@openai/codex'],
  ['pi', '@mariozechner/pi-coding-agent'],
]);

function onPath(name: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some(directory => {
    if (!path.isAbsolute(directory)) return false;
    try {
      fs.accessSync(path.join(directory, name), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export async function runSetup(opts: { codingAgent?: string; dsh?: boolean; larkCli?: boolean }) {
  if ([opts.dsh, opts.codingAgent, opts.larkCli].filter(Boolean).length > 1) {
    throw new Error('Select one tool to install');
  }
  if (opts.dsh || opts.codingAgent === 'dsh') return setupDsh();
  if (opts.codingAgent || opts.larkCli) {
    const pkg = opts.larkCli ? '@larksuite/cli' : providers.get(opts.codingAgent!);
    if (!pkg) throw new Error('Unknown provider. Install other providers using their upstream instructions.');
    const env = { ...process.env };
    delete env.WEACON_AUTH;
    await new Promise<void>((resolve, reject) => {
      const child = spawn('npm', ['install', '-g', pkg], { stdio: 'inherit', env });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('npm failed to install ' + pkg)));
    });
    return;
  }
  console.log('Weacon prerequisites (read only)');
  console.log('node ' + process.versions.node);
  for (const tool of ['git', 'npm', 'pnpm', 'weacon-agent', 'claude', 'codex', 'pi', 'dsh', 'traex', 'agy']) {
    console.log(tool + (onPath(tool) ? ' found' : ' missing'));
  }
  if (!onPath('git')) throw new Error('Install Git to manage repositories and worktrees');
  console.log('Use setup --coding-agent <name> to install a provider. Authenticate using the provider CLI.');
}
