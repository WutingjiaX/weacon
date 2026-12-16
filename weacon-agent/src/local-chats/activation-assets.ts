import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assetFromBytes, safeAssetPath } from '../agent-assets.js';
import { AgentConfigError, type AgentConfig } from '../agent-config-client.js';
import { bundleEntries, bundleFromEntries, readAgentBundle, writeAgentBundle } from '../agent-config-files.js';
import { MAX_AGENT_ZIP_BYTES } from '../agent-config-limits.js';
import { decodeAgentZip, encodeAgentZip } from '../agent-config-zip.js';
import { localChatsRoot, privateDirectory } from './store.js';

const CACHE_BYTES = 512 * 1024 * 1024;
const CACHE_AGE_MS = 7 * 24 * 60 * 60_000;
const READ_BYTES = 64 * 1024;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function digest(bytes: Buffer) { return createHash('sha256').update(bytes).digest('hex'); }
function cacheRoot() { return privateDirectory(path.join(localChatsRoot(), 'activation-assets')); }
function archivePath(requestId: string) {
  if (!UUID.test(requestId)) throw new Error('invalid activation request ID');
  return path.join(cacheRoot(), `${requestId}.zip`);
}

export async function cacheActivationAssets(requestId: string, agent: AgentConfig) {
  const bytes = encodeAgentZip(bundleEntries(agent));
  const root = cacheRoot();
  const target = archivePath(requestId);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, target);
  } finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
  const candidates = await Promise.all((await fs.readdir(root))
    .filter((name) => UUID.test(name.slice(0, -4)) && name.endsWith('.zip'))
    .map(async (name) => {
      const file = path.join(root, name);
      const stat = await fs.lstat(file).catch(() => undefined);
      return { file, stat };
    }));
  let retained = 0;
  for (const { file, stat } of candidates.sort((left, right) => (right.stat?.mtimeMs ?? 0) - (left.stat?.mtimeMs ?? 0))) {
    if (!stat?.isFile()) continue;
    if (file !== target && (stat.mtimeMs < Date.now() - CACHE_AGE_MS || retained + stat.size > CACHE_BYTES)) {
      await fs.rm(file, { force: true }).catch(() => undefined);
    } else retained += stat.size;
  }
  return digest(bytes);
}

export async function activationAssets(requestId: string, expected: string): Promise<Map<string, Buffer>> {
  const file = await fs.open(archivePath(requestId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_AGENT_ZIP_BYTES) throw new Error('invalid Agent archive');
    const bytes = await file.readFile();
    if (digest(bytes) !== expected) throw new Error('Agent archive changed');
    return decodeAgentZip(bytes);
  } finally { await file.close(); }
}

export async function materializeActivationAssets(entries: Map<string, Buffer>, agent: Omit<AgentConfig, 'agentsMd' | 'skills' | 'files'>) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'weacon-agent-'));
  const directory = path.join(root, 'files');
  try {
    await writeAgentBundle(directory, { ...agent, ...bundleFromEntries(entries) });
    return directory;
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function activationFilesMatch(directory: string, entries: Map<string, Buffer>): Promise<boolean> {
  try {
    if (await fs.realpath(directory) !== directory || (await fs.stat(directory)).mode & 0o077) return false;
    const observed = bundleEntries((await readAgentBundle(directory)).bundle);
    return observed.size === entries.size && [...observed].every(([name, bytes]) => entries.get(name)?.equals(bytes));
  } catch { return false; }
}

export function readActivationAsset(entries: Map<string, Buffer>, resource: unknown): Record<string, unknown> {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) throw new AgentConfigError('请选择 Agent 包内的文件');
  const { path: relative, offset = 0 } = resource as { path?: unknown; offset?: number };
  const file = safeAssetPath(relative);
  const bytes = entries.get(file);
  if (!bytes) throw new AgentConfigError('Agent 包内没有该文件', 'AGENT_ASSET_NOT_FOUND', 404);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) throw new AgentConfigError('文件读取偏移无效');
  const end = Math.min(bytes.length, offset + READ_BYTES);
  const chunk = offset === 0 && end === bytes.length ? assetFromBytes(file, bytes) : { path: file, content: bytes.subarray(offset, end).toString('base64'), encoding: 'base64' };
  return { ok: true, ...chunk, size: bytes.length, ...(end < bytes.length ? { nextOffset: end } : {}) };
}
