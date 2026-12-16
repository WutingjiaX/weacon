import type { CodexAppServerManager } from '../codex-app-server.js';

export function isCodexPlatformCommand(text: string): boolean {
  return /^\s*\/(?:model|plan|goal|compact|review|stop|skills|new)(?:\s|$)/.test(text);
}

/** Resolve automatic slash skills at dispatch time, never from a browser snapshot. */
export async function resolveSkillInputs(
  appServer: Pick<CodexAppServerManager, 'request'>,
  cwd: string,
  mentions: Array<{ kind: string; name?: string }>,
  text = '',
): Promise<Array<Record<string, unknown>>> {
  const requested = new Set(mentions.filter((mention) => mention.kind === 'skill' && mention.name).map((mention) => String(mention.name)));
  const automatic = isCodexPlatformCommand(text) ? undefined : text.match(/^\s*\/([^\s]+)/)?.[1];
  if (requested.size === 0 && !automatic) return [];
  let response: Record<string, unknown>;
  try {
    response = await appServer.request<Record<string, unknown>>('skills/list', { cwds: [cwd] }, requested.size ? undefined : 2_000);
  } catch (error) {
    // Automatic discovery is optional; explicit references retain their validation.
    if (requested.size) throw error;
    return [];
  }
  const inputs: Array<Record<string, unknown>> = [];
  const added = new Set<string>();
  for (const rawGroup of Array.isArray(response.data) ? response.data : []) {
    const group = (rawGroup ?? {}) as Record<string, unknown>;
    for (const rawSkill of Array.isArray(group.skills) ? group.skills : []) {
      const skill = (rawSkill ?? {}) as Record<string, unknown>;
      const name = String(skill.name ?? '');
      if ((requested.has(name) || automatic === name) && !added.has(name) && skill.enabled !== false && typeof skill.path === 'string') {
        inputs.push({ type: 'skill', name, path: skill.path });
        added.add(name);
        requested.delete(name);
      }
    }
  }
  if (requested.size > 0) throw new Error(`Codex skills not found or disabled: ${[...requested].join(', ')}`);
  return inputs;
}
