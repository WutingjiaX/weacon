import fs from 'node:fs';
import path from 'node:path';
import { codexAppServerForHome } from '../codex-app-server.js';
import { legacyCodexHome } from '../actions/provider-homes.js';
import { resolveSkillOrigin } from '../actions/skill-origin.js';
import { row, type Row } from './acp.js';

// Remote plugins can appear after the initial skills/list on a cold start.
// Subscribe before initialization so even an early refresh is observed.
async function listSkills(providerHome: string, cwd: string): Promise<Row | undefined> {
  const server = codexAppServerForHome(providerHome);
  const list = () => server.request<Row>('skills/list', { cwds: [cwd], forceReload: true }, 3000);
  let timer: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;
  const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 3000); });
  const changed = server.isRunning ? undefined : new Promise<boolean>(resolve => {
    unsubscribe = server.subscribe(event => {
      if (event.method === 'skills/changed') resolve(true);
    });
  });
  try {
    const initial = await Promise.race([list(), deadline]);
    if (!initial || !changed || !await Promise.race([changed, deadline])) return initial;
    return await Promise.race([list().catch(() => initial), deadline]) ?? initial;
  } finally {
    clearTimeout(timer);
    unsubscribe?.();
  }
}

// Query the installed catalog, not the plugin cache (which also contains
// disabled plugins and old versions). No Codex thread or Task token is needed.
export async function supplementalSkills(cwd: string): Promise<Row[]> {
  const providerHome = legacyCodexHome();
  if (!fs.existsSync(providerHome)) return [];
  try {
    const response = await listSkills(providerHome, cwd);
    const result = new Map<string, Row>();
    for (const group of Array.isArray(response?.data) ? response.data : []) {
      const { skills } = row(group);
      if (!Array.isArray(skills)) continue;
      for (const raw of skills) {
        const skill = row(raw);
        const { name, path: file } = skill;
        if (skill.enabled === false || typeof name !== 'string' || !name || result.has(name)
          || typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file) !== 'SKILL.md') continue;
        try {
          if (!fs.statSync(file).isFile()) continue;
          fs.accessSync(file, fs.constants.R_OK);
        } catch { continue; }
        const ui = row(skill.interface);
        result.set(name, {
          name, path: file, label: ui.displayName ?? name,
          description: ui.shortDescription ?? skill.shortDescription ?? skill.description ?? '',
          origin: resolveSkillOrigin({ cwd, providerHome, file, scope: skill.scope }),
        });
      }
    }
    return [...result.values()];
  } catch {
    // Codex is optional on Antigravity machines.
    return [];
  }
}
