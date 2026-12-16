import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'smol-toml';
import type { Provider, PluginResources } from './plugin-broker.js';

export const EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'] as const;
export type JsonRecord = Record<string, unknown>;
export interface HookEntry { event: string; handler: JsonRecord; matcher?: string }
export interface PluginToolEntry { configFile: string; format: 'json' | 'toml'; settings: JsonRecord }
export interface SkillEntry { directory: string; hash: string; created: boolean }
export interface PluginManifest {
  managedBy: 'weacon-cli-plugin';
  version: 1;
  provider: Provider;
  providerHome: string;
  configFile: string;
  format: 'json' | 'toml';
  agentId: string;
  bindingFingerprint: string;
  /** Durable revocation shared with the Agent while receiver cleanup is pending. */
  disabled?: boolean;
  hookHash: string;
  /** Immutable per-installation resource. Older manifests used plugins/hook.cjs. */
  hookFile?: string;
  entries: HookEntry[];
  skills: SkillEntry[];
  agentTools?: PluginToolEntry;
  priorAgentTools?: PluginToolEntry;
}
export function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}
export function hash(value: string): string { return crypto.createHash('sha256').update(value).digest('hex'); }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(record(value)[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export function providerRoot(provider: Provider, home = os.homedir(), env = process.env): string {
  return path.resolve(provider === 'pi' ? env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent') : provider === 'codex' ? env.CODEX_HOME || path.join(home, '.codex')
    : provider === 'traex' ? env.TRAE_HOME || path.join(home, '.trae')
    : env.WEACON_CLAUDE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
}
function readText(file: string): string {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
}
export function readConfig(file: string, format: 'json' | 'toml'): JsonRecord {
  const source = readText(file);
  if (!source.trim()) return {};
  const result: unknown = format === 'json' ? JSON.parse(source) : parse(source);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(`Config must be an object: ${file}`);
  return result as JsonRecord;
}
export function configTarget(provider: Provider, providerHome: string): { file: string; format: 'json' | 'toml' } {
  if (provider === 'claude-code') return { file: path.join(providerHome, 'settings.json'), format: 'json' };
  const file = path.join(providerHome, provider === 'traex' ? 'traecli.toml' : 'config.toml');
  const hooks = record(readConfig(file, 'toml').hooks);
  // hooks.state is native trust metadata, not a hook source.
  if (Object.keys(hooks).some(key => key !== 'state' && key !== 'managed_dir' && key !== 'windows_managed_dir')) return { file, format: 'toml' };
  return { file: path.join(providerHome, ...(provider === 'traex' ? ['cli', 'hooks.json'] : ['hooks.json'])), format: 'json' };
}
export function atomicWrite(file: string, content: string, backup = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const before = readText(file);
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error(`Refusing to replace symlink: ${file}`);
  if (before === content) { if (fs.existsSync(file)) fs.chmodSync(file, 0o600); return; }
  if (backup && fs.existsSync(file)) {
    const saved = `${file}.weacon-plugin.${Date.now()}-${crypto.randomUUID()}.bak`;
    fs.writeFileSync(saved, before, { mode: 0o600, flag: 'wx' });
  }
  const temporary = `${file}.${process.pid}-${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
    if (readText(file) !== before) throw new Error(`Config changed concurrently; retry: ${file}`);
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
export function installHookResource(root: string, provider: Provider, providerHome: string, source: string): string {
  const directory = path.join(root, 'hooks');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error(`Unsafe hook resource directory: ${directory}`);
  fs.chmodSync(directory, 0o700);
  const file = path.join(directory, `${provider}-${hash(providerHome).slice(0, 16)}-${hash(source)}.cjs`);
  if (fs.existsSync(file)) {
    if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink() || fs.readFileSync(file, 'utf8') !== source) {
      throw new Error(`Immutable hook resource was modified; preserve it and inspect before retrying: ${file}`);
    }
    fs.chmodSync(file, 0o600);
  } else atomicWrite(file, source);
  return file;
}
export function withFileLock<T>(file: string, action: () => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.weacon-plugin.lock`;
  try { fs.writeFileSync(lock, String(process.pid), { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let stale = false;
    const pid = Number(readText(lock));
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); } catch (failure) { stale = (failure as NodeJS.ErrnoException).code === 'ESRCH'; }
    }
    if (!stale) throw new Error(`Plugin configuration is locked: ${file}`);
    fs.unlinkSync(lock);
    return withFileLock(file, action);
  }
  const release = () => { fs.rmSync(lock, { force: true }); };
  let result: T;
  try { result = action(); } catch (error) { release(); throw error; }
  if (result instanceof Promise) return result.finally(release) as T;
  release();
  return result;
}
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
export function hookEntries(provider: Provider, providerHome: string, script: string, resourceVersion = '', agentTools = false): HookEntry[] {
  const events = agentTools && (provider === 'claude-code' || provider === 'codex') ? [...EVENTS, 'PreToolUse'] : EVENTS;
  return events.map(event => ({ event,
    ...(event === 'PreToolUse' ? { matcher: '^mcp__weacon_local_agent__(list|start|status|read)$' } : {}),
    handler: { type: 'command', command:
    [process.execPath, script, '--provider', provider, '--event', event, '--provider-home', providerHome,
      ...(resourceVersion ? ['--resource-version', resourceVersion] : []), ...(agentTools ? ['--agent-tools'] : [])].map(quote).join(' '), timeout: 3 } }));
}
export function removeHooks(config: JsonRecord, entries: HookEntry[], replacements: HookEntry[] = [], preserveIndices = false): void {
  const hooks = record(config.hooks);
  for (const { event, handler, matcher } of entries) {
    if (!Array.isArray(hooks[event])) continue;
    const groups: unknown[] = [];
    for (const [index, item] of hooks[event].entries()) {
      const group = record(item);
      if (!Array.isArray(group.hooks)) { groups.push(item); continue; }
      const replacement = replacements.find(candidate => candidate.event === event && candidate.matcher === matcher);
      if (matcher !== undefined && group.matcher !== matcher) { groups.push(item); continue; }
      const remaining = group.hooks.flatMap((hook: unknown) => canonical(hook) !== canonical(handler) ? [hook] : replacement ? [replacement.handler] : []);
      // Codex trust keys contain group indices. Keep an empty slot before later
      // user groups so uninstall does not invalidate their native trust records.
      if (remaining.length || preserveIndices && index < hooks[event].length - 1) groups.push({ ...group, hooks: remaining });
    }
    if (groups.length) hooks[event] = groups; else delete hooks[event];
  }
}
export function writeHooks(file: string, format: 'json' | 'toml', old: HookEntry[], next: HookEntry[]): void {
  withFileLock(file, () => {
    const config = readConfig(file, format);
    if (config.hooks !== undefined && (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks))) throw new Error(`Invalid hooks object: ${file}`);
    removeHooks(config, old, next, format === 'toml' || path.basename(file) === 'hooks.json');
    if (next.length) {
      const hooks = record(config.hooks);
      for (const { event, handler, matcher } of next) {
        if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error(`Invalid ${event} hook groups: ${file}`);
        const groups = hooks[event] as unknown[] | undefined ?? [];
        if (!groups.some(item => (matcher === undefined || record(item).matcher === matcher) && record(item).hooks instanceof Array
          && (record(item).hooks as unknown[]).some(hook => canonical(hook) === canonical(handler)))) {
          groups.push({ ...(matcher ? { matcher } : {}), hooks: [handler] });
        }
        hooks[event] = groups;
      }
      config.hooks = hooks;
    }
    atomicWrite(file, format === 'json' ? `${JSON.stringify(config, null, 2)}\n` : stringify(config as Parameters<typeof stringify>[0]), true);
  });
}
export function hooksPresent(manifest: PluginManifest): boolean {
  const hooks = record(readConfig(manifest.configFile, manifest.format).hooks);
  return manifest.entries.every(({ event, handler, matcher }) => Array.isArray(hooks[event]) && hooks[event].some((group: unknown) =>
    (matcher === undefined || record(group).matcher === matcher) && Array.isArray(record(group).hooks)
      && (record(group).hooks as unknown[]).some(candidate => canonical(candidate) === canonical(handler))));
}

const TOOL_SERVER = 'weacon_local_agent';
export function pluginToolEntry(provider: Provider, providerHome: string, home: string, server: string): PluginToolEntry | undefined {
  // Only protocols known to expose verified native call identity are installed automatically.
  if (provider !== 'claude-code' && provider !== 'codex') return;
  const claude = provider === 'claude-code';
  const configFile = claude
    ? path.join(providerHome === path.join(home, '.claude') ? home : providerHome, '.claude.json')
    : path.join(providerHome, 'config.toml');
  return { configFile, format: claude ? 'json' : 'toml', settings: {
    ...(claude ? { type: 'stdio' } : { cwd: path.join(home, '.weacon', 'plugins') }), command: process.execPath, args: [server, provider, providerHome],
    env: { HOME: home, ...(process.platform === 'win32' ? { USERPROFILE: home } : {}), NODE_OPTIONS: '', NODE_PATH: '' },
  } };
}

function toolServers(config: JsonRecord, format: PluginToolEntry['format']): [string, JsonRecord] {
  const field = format === 'json' ? 'mcpServers' : 'mcp_servers';
  if (config[field] !== undefined && (!config[field] || typeof config[field] !== 'object' || Array.isArray(config[field]))) {
    throw new Error('Invalid MCP server configuration');
  }
  return [field, record(config[field])];
}

function sameToolTransport(value: unknown, settings: JsonRecord): boolean {
  const config = record(value);
  return ['type', 'command', 'args', 'env', 'cwd'].every((key) => canonical(config[key]) === canonical(settings[key]));
}

export function pluginToolsPresent(entry: PluginToolEntry, checkEnabled = true): boolean {
  const [, servers] = toolServers(readConfig(entry.configFile, entry.format), entry.format);
  return sameToolTransport(servers[TOOL_SERVER], entry.settings) && (!checkEnabled || record(servers[TOOL_SERVER]).enabled !== false);
}

export function writePluginTools(entry: PluginToolEntry, previous?: PluginToolEntry, uninstall = false): void {
  withFileLock(entry.configFile, () => {
    const config = readConfig(entry.configFile, entry.format);
    const [field, servers] = toolServers(config, entry.format);
    const current = servers[TOOL_SERVER];
    if (uninstall) {
      if (canonical(current) !== canonical(entry.settings)) return;
      delete servers[TOOL_SERVER];
    } else {
      if (sameToolTransport(current, entry.settings)) return;
      if (current !== undefined && (previous?.configFile !== entry.configFile
        || !sameToolTransport(current, previous.settings))) {
        throw new Error('The Weacon MCP name is already configured by the user. Preserve it and review the MCP installation.');
      }
      servers[TOOL_SERVER] = { ...record(current), ...entry.settings };
    }
    if (Object.keys(servers).length) config[field] = servers; else delete config[field];
    atomicWrite(entry.configFile, entry.format === 'json' ? `${JSON.stringify(config, null, 2)}\n` : stringify(config as Parameters<typeof stringify>[0]), true);
  });
}
export function readManifest(file: string): PluginManifest | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as PluginManifest;
    if (value.managedBy !== 'weacon-cli-plugin' || value.version !== 1 || !Array.isArray(value.entries) || !Array.isArray(value.skills)) throw new Error('Invalid plugin manifest');
    return value;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export function skillHash(files: Record<string, string>): string { return hash(canonical(files)); }
export function skillsPresent(manifest: PluginManifest, resources: PluginResources['skills']): boolean {
  return manifest.skills.length === resources.length && resources.every(skill => {
    const directory = path.join(manifest.providerHome, 'skills', skill.name);
    try {
      return manifest.skills.some(entry => entry.directory === directory) && fs.lstatSync(directory).isDirectory()
        && skillHash(directoryFiles(directory)) === skillHash(skill.files);
    } catch { return false; }
  });
}
function directoryFiles(directory: string): Record<string, string> {
  const files: Record<string, string> = {};
  const collect = (current: string, prefix = ''): void => {
    for (const child of fs.readdirSync(current, { withFileTypes: true })) {
      const name = `${prefix}${child.name}`;
      if (name === '.weacon-plugin-managed.json') continue;
      if (child.isDirectory()) collect(path.join(current, child.name), `${name}/`);
      else if (child.isFile()) files[name] = fs.readFileSync(path.join(current, child.name), 'utf8');
      else files[name] = '__modified_symlink__';
    }
  };
  collect(directory);
  return files;
}
export function installSkills(home: string, resources: PluginResources['skills'], old: SkillEntry[] = []): SkillEntry[] {
  const plans = resources.map(skill => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || !skill.files['SKILL.md']) throw new Error('Invalid Agent skill resource');
    const directory = path.join(home, 'skills', skill.name);
    for (const name of Object.keys(skill.files)) {
      if (path.isAbsolute(name) || name.split(/[\\/]/).some(part => !part || part === '..' || part === '.')) throw new Error('Invalid skill resource path');
    }
    const expected = skillHash(skill.files);
    const prior = old.find(entry => entry.directory === directory);
    const existed = fs.existsSync(directory);
    const regularDirectory = existed && fs.lstatSync(directory).isDirectory();
    const actual = regularDirectory ? directoryFiles(directory) : {};
    const same = regularDirectory && skillHash(actual) === expected;
    // Repair missing files while preserving changed/extra files and user-owned directories.
    const officialMarker = skill.files['.weacon-managed.json'];
    const owned = (prior?.created && readText(path.join(directory, '.weacon-plugin-managed.json')) === JSON.stringify({ managedBy: 'weacon-cli-plugin', hash: prior.hash }))
      || (officialMarker && actual['.weacon-managed.json'] === officialMarker);
    const missingOnly = regularDirectory && owned && Object.entries(actual).every(([name, content]) => skill.files[name] === content);
    if (existed && !same && !missingOnly && (!prior?.created || !regularDirectory || skillHash(actual) !== prior.hash)) {
      throw new Error(`Existing Skill differs; preserve it and reconcile through weacon-agent first: ${directory}`);
    }
    return { skill, directory, expected, existed, same, created: prior?.created ?? !existed };
  });
  const changed: Array<{ directory: string; displaced?: string }> = [];
  try {
    for (const plan of plans) {
      if (plan.same) continue;
      const temporary = `${plan.directory}.weacon-${crypto.randomUUID()}.tmp`;
      fs.mkdirSync(temporary, { recursive: true, mode: 0o700 });
      try {
        for (const [name, content] of Object.entries(plan.skill.files)) atomicWrite(path.join(temporary, name), content);
        atomicWrite(path.join(temporary, '.weacon-plugin-managed.json'), JSON.stringify({ managedBy: 'weacon-cli-plugin', hash: plan.expected }));
        const displaced = plan.existed ? `${plan.directory}.weacon-${crypto.randomUUID()}.old` : undefined;
        if (displaced) fs.renameSync(plan.directory, displaced);
        changed.push({ directory: plan.directory, displaced });
        fs.renameSync(temporary, plan.directory);
      } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
    }
  } catch (error) {
    for (const item of changed.reverse()) {
      fs.rmSync(item.directory, { recursive: true, force: true });
      if (item.displaced) fs.renameSync(item.displaced, item.directory);
    }
    throw error;
  }
  for (const item of changed) if (item.displaced) fs.rmSync(item.displaced, { recursive: true, force: true });
  return plans.map(plan => ({ directory: plan.directory, hash: plan.expected, created: plan.created }));
}
export function uninstallSkills(entries: SkillEntry[]): void {
  for (const entry of entries) {
    if (!entry.created) continue;
    const marker = path.join(entry.directory, '.weacon-plugin-managed.json');
    let owned: { managedBy?: string; hash?: string };
    try { owned = JSON.parse(readText(marker)); } catch { continue; }
    if (owned.managedBy !== 'weacon-cli-plugin' || owned.hash !== entry.hash) continue;
    const files = directoryFiles(entry.directory);
    if (skillHash(files) === entry.hash) fs.rmSync(entry.directory, { recursive: true });
  }
}
