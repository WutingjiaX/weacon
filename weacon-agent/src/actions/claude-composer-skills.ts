import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSkillOrigin, type SkillOrigin } from './skill-origin.js';

export interface ClaudeComposerCommand {
  name: string;
  description: string;
  kind: 'agent';
  source: 'builtin' | 'skill' | 'plugin' | 'project' | 'user' | 'runtime';
  dispatch: 'claude';
  origin?: SkillOrigin;
}

function frontmatterValue(source: string, key: string): string | undefined {
  const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const value = frontmatter?.[1].match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.trim();
  return value?.replace(/^(['"])(.*)\1$/, '$2');
}

function canonical(directory: string): string {
  try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
}

export function discoverClaudeCommands(cwd: string, providerHome = path.join(os.homedir(), '.claude')): ClaudeComposerCommand[] {
  const discovered: ClaudeComposerCommand[] = [];
  // User first, then farthest to nearest project: metadata follows Claude's project override.
  const projects: string[] = [];
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    if (canonical(directory) !== canonical(os.homedir()) && canonical(path.join(directory, '.claude')) !== canonical(providerHome)) projects.unshift(path.join(directory, '.claude'));
    if (path.dirname(directory) === directory) break;
  }
  const roots = [{ dir: providerHome, scope: 'user' }, ...projects.map((dir) => ({ dir, scope: 'project' }))];
  const addMarkdown = (file: string, fallbackName: string, source: ClaudeComposerCommand['source'], scope: string, pluginName?: string) => {
    try {
      const content = fs.readFileSync(file, 'utf8');
      if (frontmatterValue(content, 'user-invocable') === 'false') return;
      const name = frontmatterValue(content, 'name') || fallbackName;
      if (!/^[A-Za-z0-9:_-]+$/.test(name)) return;
      discovered.push({
        name,
        description: frontmatterValue(content, 'description') || 'Claude Skill',
        kind: 'agent', source, dispatch: 'claude',
        origin: resolveSkillOrigin({ file, scope, providerHome, cwd, pluginName, plugin: source === 'plugin' }),
      });
    } catch { /* Removed or unreadable customizations are omitted. */ }
  };
  for (const root of roots) {
    const skillsDir = path.join(root.dir, 'skills');
    try {
      for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          const scope = canonical(skillsDir) === canonical(path.join(providerHome, 'skills')) ? 'user' : root.scope;
          addMarkdown(path.join(skillsDir, entry.name, 'SKILL.md'), entry.name, 'skill', scope);
        }
      }
    } catch { /* Missing customization directories are normal. */ }
    const commandsDir = path.join(root.dir, 'commands');
    try {
      for (const entry of fs.readdirSync(commandsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) addMarkdown(path.join(commandsDir, entry.name), entry.name.slice(0, -3), root.scope as 'project' | 'user', root.scope);
      }
    } catch { /* Legacy commands are optional. */ }
  }
  const pluginCache = path.join(providerHome, 'plugins', 'cache');
  const pending = [{ dir: pluginCache, depth: 0 }];
  const visited = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current.depth > 8) continue;
    try {
      const realDir = fs.realpathSync(current.dir);
      if (visited.has(realDir)) continue;
      visited.add(realDir);
      for (const entry of fs.readdirSync(current.dir, { withFileTypes: true })) {
        const file = path.join(current.dir, entry.name);
        if (entry.isFile() && entry.name === 'SKILL.md' && path.basename(path.dirname(path.dirname(file))) === 'skills') {
          const pluginName = path.relative(pluginCache, file).split(path.sep)[1];
          addMarkdown(file, path.basename(path.dirname(file)), 'plugin', 'user', pluginName);
        } else if (entry.isDirectory() || entry.isSymbolicLink()) pending.push({ dir: file, depth: current.depth + 1 });
      }
    } catch { /* Missing, unreadable, or concurrently updated plugin caches are omitted. */ }
  }
  return discovered;
}
