import { MAX_AGENT_FILE_BYTES, MAX_AGENT_ZIP_BYTES, MAX_AGENT_BUNDLE_BYTES, MAX_AGENT_BUNDLE_FILES, MAX_AGENT_DIRECTORIES } from './agent-config-limits.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentConfigError, type AgentConfig, type AgentFile, type AgentScope } from './agent-config-client.js';
import { assetBytes, assetFromBytes, agentAssetFiles, safeAssetPath, validateAssetBundle } from './agent-assets.js';
import { decodeAgentZip, encodeAgentZip } from './agent-config-zip.js';

export interface AgentBundle { agentsMd: string; skills: AgentFile[]; files?: AgentFile[] }
export interface AgentManifest { format: 1; id?: number; name: string; scope?: AgentScope; teamId?: number; version?: string }
export function safeAgentPath(value: string): string {
  try { return safeAssetPath(value); } catch (error) { throw new AgentConfigError((error as Error).message); }
}
export function validateBundle(bundle: AgentBundle): AgentBundle {
  try { return validateAssetBundle(bundle.agentsMd, agentAssetFiles(bundle)); }
  catch (error) { throw new AgentConfigError((error as Error).message); }
}
export function bundleEntries(bundle: AgentBundle): Map<string, Buffer> {
  const valid = validateBundle(bundle);
  return new Map([['AGENTS.md', Buffer.from(valid.agentsMd)], ...agentAssetFiles(valid).map((file): [string, Buffer] => [file.path, Buffer.from(assetBytes(file))])]);
}
export function bundleFromEntries(entries: Map<string, Uint8Array>): AgentBundle {
  const agents = entries.get('AGENTS.md');
  if (agents === undefined) throw new AgentConfigError('配置必须包含根 AGENTS.md');
  const agentsMd = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(agents);
  return validateBundle({ agentsMd, skills: [], files: [...entries].filter(([name]) => name !== 'AGENTS.md').map(([name, body]) => assetFromBytes(name, body)) });
}
function parseManifest(value: unknown): AgentManifest | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const parsed = value as AgentManifest;
  if (parsed.format !== 1 || typeof parsed.name !== 'string') return undefined;
  if (parsed.id !== undefined && (!Number.isSafeInteger(parsed.id) || parsed.id < 1 || !['personal', 'team'].includes(parsed.scope ?? '') || typeof parsed.version !== 'string' || !parsed.version)) return undefined;
  if (parsed.scope === 'team' && (!Number.isSafeInteger(parsed.teamId) || Number(parsed.teamId) < 1)) return undefined;
  if (parsed.scope === 'personal' && parsed.teamId !== undefined) return undefined;
  return parsed;
}
// Sync state lives beside the asset directory, leaving every name inside available to the user.
function manifestPath(directory: string): string { return `${path.resolve(directory)}.weacon-agent-sync.json`; }
async function assertNoSymlink(target: string): Promise<void> {
  const absolute = path.resolve(target), root = path.parse(absolute).root;
  let current = root;
  for (const segment of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const info = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw new AgentConfigError(`不允许符号链接：${current}`);
  }
}
export async function readAgentBundle(source: string): Promise<{ bundle: AgentBundle; manifest?: AgentManifest }> {
  await assertNoSymlink(source);
  const stat = await fs.lstat(source);
  if (stat.isFile()) {
    if (stat.size > MAX_AGENT_ZIP_BYTES) throw new AgentConfigError('ZIP 不能超过 100 MiB');
    const entries = decodeAgentZip(await fs.readFile(source));
    let manifest = parseManifest(entries.syncManifest);
    if (!manifest && entries.has('agent.json')) {
      try { manifest = parseManifest(JSON.parse(entries.get('agent.json')!.toString('utf8'))); } catch { /* Ordinary asset. */ }
    }
    return { bundle: bundleFromEntries(entries), manifest };
  }
  if (!stat.isDirectory()) throw new AgentConfigError('来源必须是目录或 ZIP');
  const entries = new Map<string, Buffer>(); let total = 0, directories = 0;
  async function visit(relative: string): Promise<void> {
    for (const child of await fs.readdir(path.join(source, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${child.name}` : child.name;
      safeAgentPath(name);
      if (child.isSymbolicLink()) throw new AgentConfigError(`不允许符号链接：${name}`);
      if (child.isDirectory()) {
        if (++directories > MAX_AGENT_DIRECTORIES) throw new AgentConfigError('配置目录数量超过限制');
        await visit(name); continue;
      }
      if (!child.isFile()) throw new AgentConfigError(`不支持的文件类型：${name}`);
      const info = await fs.stat(path.join(source, name)); total += info.size;
      if (info.size > MAX_AGENT_FILE_BYTES || total > MAX_AGENT_BUNDLE_BYTES || entries.size >= MAX_AGENT_BUNDLE_FILES) throw new AgentConfigError('配置超过大小或文件数限制');
      entries.set(name, await fs.readFile(path.join(source, name)));
    }
  }
  await visit('');
  let manifest: AgentManifest | undefined;
  const sidecar = manifestPath(source);
  await assertNoSymlink(sidecar);
  try { manifest = parseManifest(JSON.parse(await fs.readFile(sidecar, 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // Accept old pull identities without dropping the user's agent.json asset.
  if (!manifest && entries.has('agent.json')) {
    try { manifest = parseManifest(JSON.parse(entries.get('agent.json')!.toString('utf8'))); } catch { /* Ordinary asset. */ }
  }
  return { bundle: bundleFromEntries(entries), manifest };
}
function syncManifest(agent: AgentConfig): AgentManifest {
  return { format: 1, id: agent.id, name: agent.name, scope: agent.scope, teamId: agent.teamId, version: agent.version };
}
export async function writeAgentBundle(target: string, agent: AgentConfig): Promise<void> {
  const entries = bundleEntries(agent);
  await assertNoSymlink(target);
  if (target.toLowerCase().endsWith('.zip')) { await fs.writeFile(target, encodeAgentZip(entries, syncManifest(agent)), { flag: 'wx', mode: 0o600 }); return; }
  const sidecar = manifestPath(target);
  await assertNoSymlink(sidecar);
  // Reserve metadata before creating the directory so an existing sidecar is never overwritten.
  await fs.writeFile(sidecar, `${JSON.stringify(syncManifest(agent), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  try { await fs.mkdir(target, { recursive: false, mode: 0o700 }); }
  catch (error) { await fs.unlink(sidecar); throw error; }
  for (const [name, content] of entries) {
    await fs.mkdir(path.dirname(path.join(target, name)), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(target, name), content, { flag: 'wx', mode: 0o600 });
  }
}
export function mergeAgentBundle(remote: AgentBundle, local: AgentBundle, prune = false): { bundle: AgentBundle; changes: { path: string; kind: string }[] } {
  const before = bundleEntries(remote), after = prune ? bundleEntries(local) : new Map([...before, ...bundleEntries(local)]);
  const changes: { path: string; kind: string }[] = [];
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (!before.get(name)?.equals(after.get(name) ?? Buffer.alloc(0)) || before.has(name) !== after.has(name)) changes.push({ path: name, kind: !after.has(name) ? 'delete' : !before.has(name) ? 'add' : 'modify' });
  }
  return { bundle: bundleFromEntries(after), changes };
}
export async function updateManifestVersion(directory: string, agent: AgentConfig): Promise<void> {
  if ((await fs.stat(directory)).isFile()) return;
  const file = manifestPath(directory); await assertNoSymlink(file);
  await fs.writeFile(file, `${JSON.stringify(syncManifest(agent), null, 2)}\n`, { mode: 0o600 });
}
