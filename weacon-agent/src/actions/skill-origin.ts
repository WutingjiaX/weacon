import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SkillOrigin {
  scope: 'system' | 'user' | 'project' | 'unknown';
  official?: boolean;
  plugin?: boolean;
  pluginName?: string;
}

interface OriginContext {
  cwd?: string;
  providerHome?: string;
  scope?: unknown;
  file?: unknown;
  plugin?: boolean;
  pluginName?: string;
}

export function skillScope(value: unknown): SkillOrigin['scope'] {
  switch (typeof value === 'string' ? value.toLowerCase() : '') {
    case 'system': case 'builtin': case 'built-in': case 'admin': return 'system';
    case 'user': case 'global': return 'user';
    case 'repo': case 'project': return 'project';
    default: return 'unknown';
  }
}

function real(file: string): string {
  try { return fs.realpathSync(file); } catch { return path.resolve(file); }
}

function within(file: string, root: string): boolean {
  const relative = path.relative(real(root), file);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function managed(file: string): boolean {
  try {
    const directory = path.basename(file) === 'SKILL.md' ? path.dirname(file) : file;
    const marker = JSON.parse(fs.readFileSync(path.join(directory, '.weacon-managed.json'), 'utf8'));
    return marker?.managedBy === 'weacon-agent' && typeof marker.name === 'string' && Boolean(marker.name)
      && typeof marker.version === 'string' && Boolean(marker.version)
      && typeof marker.contentHash === 'string' && Boolean(marker.contentHash);
  } catch { return false; }
}

/** Presentation metadata only. Paths stay on the DevBox, never become invocation inputs. */
export function resolveSkillOrigin(context: OriginContext): SkillOrigin {
  const file = typeof context.file === 'string' && path.isAbsolute(context.file) ? real(context.file) : undefined;
  const origin: SkillOrigin = { scope: skillScope(context.scope) };
  if (context.plugin || context.pluginName) origin.plugin = true;
  if (context.pluginName) origin.pluginName = context.pluginName;
  if (file && managed(file)) return { scope: 'system', official: true };

  const home = os.homedir();
  const homes = [context.providerHome, path.join(home, '.claude'), path.join(home, '.codex'),
    path.join(home, '.trae'), path.join(home, '.pi', 'agent')].filter((item): item is string => Boolean(item));
  if (file) {
    for (const providerHome of homes) {
      const cache = path.join(providerHome, 'plugins', 'cache');
      if (within(file, cache)) {
        origin.plugin = true;
        origin.pluginName ??= path.relative(real(cache), file).split(path.sep)[1];
        if (origin.scope === 'unknown') origin.scope = 'user';
      }
      // A Task home can link a custom global skill store. Compare real roots.
      if (origin.scope === 'unknown' && within(file, path.join(providerHome, 'skills'))) origin.scope = 'user';
    }
    if (origin.scope === 'unknown' && within(file, path.join(home, '.agents', 'skills'))) origin.scope = 'user';
    if (origin.scope === 'unknown' && context.cwd) {
      let directory = path.resolve(context.cwd);
      for (;;) {
        if (directory !== home && ['.agents', '.claude', '.codex', '.traex', '.trae', '.pi']
          .some((name) => within(file, path.join(directory, name, 'skills')))) {
          origin.scope = 'project';
          break;
        }
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
    }
  }
  return origin;
}

/** Codex and TraeX share the Skill list shape, but keep their own RPC/runtime. */
export function simplifyComposerSkills(value: unknown, context: OriginContext = {}): unknown[] {
  const response = (value ?? {}) as Record<string, unknown>;
  return (Array.isArray(response.data) ? response.data : []).flatMap((rawGroup) => {
    const group = (rawGroup ?? {}) as Record<string, unknown>;
    return (Array.isArray(group.skills) ? group.skills : []).map((rawSkill) => {
      const skill = (rawSkill ?? {}) as Record<string, unknown>;
      const ui = (skill.interface && typeof skill.interface === 'object' ? skill.interface : {}) as Record<string, unknown>;
      return {
        name: skill.name,
        label: ui.displayName ?? skill.name,
        description: ui.shortDescription ?? skill.shortDescription ?? skill.description,
        scope: skill.scope,
        enabled: skill.enabled !== false,
        origin: resolveSkillOrigin({ ...context, file: skill.path, scope: skill.scope }),
      };
    });
  });
}
