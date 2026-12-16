import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { temporaryChatIsActive } from './temporary-chat.js';
import { piHomeForSession } from './provider-homes.js';
import { resolveSkillOrigin, type SkillOrigin } from './skill-origin.js';

export type PiComposerSkill = { name: string; label: string; description?: string; location?: string; origin?: SkillOrigin };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function userPiSkills(providerHome: string): PiComposerSkill[] {
  const root = path.join(providerHome, 'skills');
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.'))
      .map((entry) => ({ name: entry.name, label: entry.name, origin: resolveSkillOrigin({
        scope: 'user', file: path.join(root, entry.name, 'SKILL.md'), providerHome: path.dirname(root),
      }) }));
  } catch { return []; }
}

export function simplifyPiSkills(commands: unknown[], cwd: string, providerHome: string): PiComposerSkill[] {
  return commands.flatMap((raw): PiComposerSkill[] => {
    const command = record(raw);
    if (command.source !== 'skill' || typeof command.name !== 'string' || !command.name.startsWith('skill:')) return [];
    const name = command.name.slice('skill:'.length);
    if (!name) return [];
    const sourceInfo = record(command.sourceInfo);
    const location = typeof command.location === 'string' ? command.location : sourceInfo.scope;
    return [{
      name, label: name,
      ...(typeof command.description === 'string' && command.description ? { description: command.description } : {}),
      ...(typeof location === 'string' && location ? { location } : {}),
      origin: resolveSkillOrigin({ cwd, providerHome, scope: sourceInfo.scope ?? location, file: sourceInfo.path ?? command.path }),
    }];
  });
}

/** Ask Pi itself so Composer sees exactly the skills that a trusted turn will
 * load, including project settings, packages, .pi/skills, and ancestor
 * .agents/skills directories. The probe is ephemeral, offline, and does not
 * load extensions or persist a trust decision. */
export async function probePiSkills(taskId: string, cwd: string): Promise<PiComposerSkill[]> {
  const providerHome = piHomeForSession(taskId);
  const child = spawn('pi', ['--mode', 'rpc', '--approve', '--no-session', '--no-extensions', '--no-prompt-templates', '--no-themes', '--offline'], {
    cwd,
    env: { ...process.env, PI_CODING_AGENT_DIR: providerHome },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;
    // Never re-enter a retired Home from a process event callback. Resolution
    // can throw after reset has durably fenced this accepted options request.
    const fallback = () => temporaryChatIsActive() ? userPiSkills(providerHome) : [];
    const finish = (read: () => PiComposerSkill[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        const forceKill = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 1_000);
        forceKill.unref();
      }
      try { resolve(temporaryChatIsActive() ? read() : []); }
      catch { resolve([]); }
    };
    const timeout = setTimeout(() => finish(fallback), 5_000);
    timeout.unref();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        try {
          const response = JSON.parse(line) as Record<string, unknown>;
          if (response.type !== 'response' || response.id !== 'weacon-options-skills') continue;
          const commands = record(response.data).commands;
          if (response.success !== true || !Array.isArray(commands)) return finish(fallback);
          finish(() => simplifyPiSkills(commands, cwd, providerHome));
        } catch { /* ignore malformed/incomplete protocol rows */ }
      }
    });
    child.once('error', () => finish(fallback));
    child.once('close', () => finish(fallback));
    child.once('spawn', () => child.stdin?.write(`${JSON.stringify({ id: 'weacon-options-skills', type: 'get_commands' })}\n`));
  });
}
