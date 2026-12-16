import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { weaconHome } from './identity.js';

const MARKER_FILE = '.weacon-managed.json';
const SAFE_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

interface SkillManifest {
  name: string;
  version: string;
  scope?: 'global' | 'bot' | 'disabled';
  replaces?: string[];
}

interface ManagedMarker extends SkillManifest {
  managedBy: 'weacon-agent';
  contentHash: string;
}

export interface ManagedSkillResult {
  provider: 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh' | 'antigravity';
  skill: string;
  status: 'installed' | 'updated' | 'unchanged' | 'failed';
  error?: string;
}

const PROVIDER_ROOTS = [
  { provider: 'claude-code' as const, env: ['WEACON_CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR'], fallback: '.claude' },
  { provider: 'codex' as const, env: ['CODEX_HOME'], fallback: '.codex' },
  { provider: 'traex' as const, env: ['TRAE_HOME'], fallback: '.trae' },
  { provider: 'pi' as const, env: ['PI_CODING_AGENT_DIR'], fallback: path.join('.pi', 'agent') },
  { provider: 'dsh' as const, env: [], fallback: '.dsh' },
  { provider: 'antigravity' as const, env: [], fallback: path.join('.gemini', 'antigravity-cli') },
];

function packagedSkillsRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'managed-skills');
}

/** Same package resources and ownership hash used by startup reconciliation. */
export function managedSkillResources(): { name: string; version: string; files: Record<string, string> }[] {
  const root = packagedSkillsRoot();
  return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    const source = path.join(root, entry.name);
    const manifest = readManifest(source);
    if (manifest.scope === 'bot' || manifest.scope === 'disabled') return [];
    // Match installSkill's tree byte for byte so an existing official install is reused.
    const files = skillFiles(source);
    files[MARKER_FILE] = `${JSON.stringify({ ...manifest, managedBy: 'weacon-agent', contentHash: contentHash(source) }, null, 2)}\n`;
    return [{ name: manifest.name, version: manifest.version, files }];
  });
}

function providerHome(envNames: string[], fallback: string): string {
  for (const name of envNames) {
    const value = process.env[name];
    if (value) return path.resolve(value);
  }
  return path.join(os.homedir(), fallback);
}

function readManifest(skillRoot: string): SkillManifest {
  if (!fs.lstatSync(path.join(skillRoot, 'manifest.json')).isFile()) throw new Error(`Unsafe Skill manifest: ${skillRoot}`);
  const parsed = JSON.parse(fs.readFileSync(path.join(skillRoot, 'manifest.json'), 'utf8')) as Partial<SkillManifest>;
  if (!parsed.name || !SAFE_SKILL_NAME.test(parsed.name) || !parsed.version) {
    throw new Error(`invalid managed skill manifest: ${skillRoot}`);
  }
  if (!fs.statSync(path.join(skillRoot, 'SKILL.md')).isFile()) {
    throw new Error(`managed skill is missing SKILL.md: ${parsed.name}`);
  }
  const replaces = parsed.replaces;
  if (parsed.scope !== undefined && !['global', 'bot', 'disabled'].includes(parsed.scope)) throw new Error('invalid managed skill scope');
  if (replaces !== undefined && (!Array.isArray(replaces) || replaces.some((name) => typeof name !== 'string' || !SAFE_SKILL_NAME.test(name)))) {
    throw new Error(`invalid managed skill replacements: ${skillRoot}`);
  }
  return { name: parsed.name, version: parsed.version, ...(parsed.scope ? { scope: parsed.scope } : {}), ...(replaces?.length ? { replaces } : {}) };
}

function contentHash(skillRoot: string): string {
  const hash = crypto.createHash('sha256');
  const files: Record<string, string> = { ...skillFiles(skillRoot), 'manifest.json': fs.readFileSync(path.join(skillRoot, 'manifest.json'), 'utf8') };
  for (const name of Object.keys(files).sort()) {
    hash.update(name);
    hash.update('\0');
    hash.update(files[name]);
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Collect a self-contained bundle. Never follow links into another package or Home. */
function skillFiles(directory: string): Record<string, string> {
  if (!fs.lstatSync(directory).isDirectory()) throw new Error(`Unsafe Skill directory: ${directory}`);
  const files: Record<string, string> = {};
  const collect = (current: string, prefix = ''): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = `${prefix}${entry.name}`;
      if (['manifest.json', MARKER_FILE, '.weacon-plugin-managed.json'].includes(name)) continue;
      if (entry.name.includes('\\') || entry.isSymbolicLink()) throw new Error(`Unsafe Skill resource: ${name}`);
      if (prefix && entry.name === 'SKILL.md') throw new Error(`Internal capabilities must use ordinary Markdown: ${name}`);
      if (entry.isDirectory()) collect(path.join(current, entry.name), `${name}/`);
      else if (entry.isFile()) files[name] = fs.readFileSync(path.join(current, entry.name), 'utf8');
      else throw new Error(`Unsupported Skill resource: ${name}`);
    }
  };
  collect(directory);
  return files;
}

function filesPresent(directory: string, expected: Record<string, string>): boolean {
  try {
    const actual = skillFiles(directory);
    return Object.keys(actual).length === Object.keys(expected).length
      && Object.entries(expected).every(([name, content]) => actual[name] === content);
  } catch { return false; }
}

function readMarker(target: string): ManagedMarker | null {
  try {
    if (!fs.lstatSync(target).isDirectory() || !fs.lstatSync(path.join(target, MARKER_FILE)).isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(path.join(target, MARKER_FILE), 'utf8')) as Partial<ManagedMarker>;
    return parsed.managedBy === 'weacon-agent' && parsed.name && parsed.version && parsed.contentHash
      ? parsed as ManagedMarker
      : null;
  } catch {
    return null;
  }
}

function movePath(source: string, target: string): void {
  try {
    fs.renameSync(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.cpSync(source, target, { recursive: true, errorOnExist: true, preserveTimestamps: true });
    fs.rmSync(source, { recursive: true, force: true });
  }
}

function backupUserSkill(provider: string, skill: string, target: string): string {
  const backupRoot = path.join(weaconHome(), 'backups', 'managed-skills', provider, skill);
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const suffix = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}`;
  const backup = path.join(backupRoot, suffix);
  movePath(target, backup);
  return backup;
}

function installSkill(
  source: string,
  target: string,
  marker: ManagedMarker,
  provider: string,
): 'installed' | 'updated' | 'unchanged' {
  const files = skillFiles(source);
  const existing = readMarker(target);
  if (existing?.contentHash === marker.contentHash && existing.version === marker.version && filesPresent(target, files)) return 'unchanged';

  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temporary = path.join(parent, `.${marker.name}.weacon-${process.pid}-${crypto.randomUUID()}.tmp`);
  fs.mkdirSync(temporary, { mode: 0o700 });
  let displaced: string | undefined;
  let userBackup: string | undefined;
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(temporary, name);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, content, { mode: 0o600 });
    }
    fs.writeFileSync(path.join(temporary, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
    const existed = fs.existsSync(target);
    if (existed && !existing) userBackup = backupUserSkill(provider, marker.name, target);
    else if (existed) {
      displaced = path.join(parent, `.${marker.name}.weacon-${process.pid}-${crypto.randomUUID()}.old`);
      fs.renameSync(target, displaced);
    }
    fs.renameSync(temporary, target);
    if (displaced) fs.rmSync(displaced, { recursive: true, force: true });
    return existed ? 'updated' : 'installed';
  } catch (error) {
    if (displaced && !fs.existsSync(target) && fs.existsSync(displaced)) fs.renameSync(displaced, target);
    if (userBackup && !fs.existsSync(target) && fs.existsSync(userBackup)) movePath(userBackup, target);
    throw error;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function removeReplacedSkills(skillsRoot: string, manifest: SkillManifest): void {
  for (const name of manifest.replaces ?? []) {
    if (name === manifest.name) continue;
    const target = path.join(skillsRoot, name);
    if (readMarker(target)) fs.rmSync(target, { recursive: true, force: true });
  }
}

function removeManagedSkill(home: string, name: string): void {
  const target = path.join(home, 'skills', name);
  if (readMarker(target)) fs.rmSync(target, { recursive: true, force: true });
}

/** Retire obsolete global installs in custom Homes reached by plugin reconciliation. */
export function removeInactiveManagedSkills(home: string): void {
  const root = packagedSkillsRoot();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = readManifest(path.join(root, entry.name));
    if (manifest.scope === 'bot' || manifest.scope === 'disabled') removeManagedSkill(home, manifest.name);
    else {
      const target = path.join(home, 'skills', manifest.name);
      // Retire old global entries only after the complete replacement is installed.
      if (filesPresent(target, skillFiles(path.join(root, entry.name)))) removeReplacedSkills(path.join(home, 'skills'), manifest);
    }
  }
}

export function reconcileManagedSkills(skillsRoot = packagedSkillsRoot()): ManagedSkillResult[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
  } catch (error) {
    return [{
      provider: 'claude-code',
      skill: '*',
      status: 'failed',
      error: `cannot read packaged skills: ${error instanceof Error ? error.message : String(error)}`,
    }];
  }

  const results: ManagedSkillResult[] = [];
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const source = path.join(skillsRoot, entry.name);
    let manifest: SkillManifest;
    let hash: string;
    try {
      manifest = readManifest(source);
      hash = contentHash(source);
    } catch (error) {
      results.push({ provider: 'claude-code', skill: entry.name, status: 'failed', error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const marker: ManagedMarker = { ...manifest, managedBy: 'weacon-agent', contentHash: hash };
    if (manifest.scope === 'bot' || manifest.scope === 'disabled') {
      // Keep package sources, but retire only Weacon-owned global installations.
      for (const definition of PROVIDER_ROOTS) {
        try {
          removeManagedSkill(providerHome(definition.env, definition.fallback), manifest.name);
        } catch (error) {
          results.push({ provider: definition.provider, skill: manifest.name, status: 'failed', error: error instanceof Error ? error.message : String(error) });
        }
      }
      continue;
    }
    for (const definition of PROVIDER_ROOTS) {
      try {
        const root = path.join(providerHome(definition.env, definition.fallback), 'skills');
        const status = installSkill(source, path.join(root, manifest.name), marker, definition.provider);
        removeReplacedSkills(root, manifest);
        results.push({ provider: definition.provider, skill: manifest.name, status });
      } catch (error) {
        results.push({
          provider: definition.provider,
          skill: manifest.name,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return results;
}
