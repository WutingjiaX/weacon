import path from 'node:path';
import type { TraexAppServerManager } from '../traex-app-server.js';

/** Keep the platform's TraeX skill discovery aligned with the project convention. */
export function traexDefaultSkillRoots(cwd: string): string[] {
  return [path.join(cwd, '.traex', 'skills')];
}

const TRAEX_EXTRA_SKILL_ROOTS_METHOD = 'skills/extraRoots/set';

/** Older TraeX app-servers do not expose the optional project skill-roots RPC. */
export function isUnsupportedTraexSkillRootsError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'code' in error && error.code === -32601) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/method not found|unknown method|unsupported method/i.test(message)) return true;
  return message.toLowerCase().includes('unknown variant')
    && message.includes(TRAEX_EXTRA_SKILL_ROOTS_METHOD);
}

export async function configureTraexSkillRoots(
  appServer: TraexAppServerManager,
  cwd: string,
): Promise<boolean> {
  try {
    await appServer.request(TRAEX_EXTRA_SKILL_ROOTS_METHOD, {
      extraRoots: traexDefaultSkillRoots(cwd),
    });
    return true;
  } catch (error) {
    if (isUnsupportedTraexSkillRootsError(error)) return false;
    throw error;
  }
}

export { simplifyComposerSkills as simplifyTraexSkills } from './skill-origin.js';
