import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { tasksRoot } from '../identity.js';
import { assetBytes, agentAssetFiles, validateAssetBundle, type AgentAssetFile } from '../agent-assets.js';

interface RuntimeManifest { agentConfigId: number | null; revision: string; contentHash: string }
interface OverlayMarker extends RuntimeManifest { globalEntries: string[] }
function baseRuntimeRoot(taskId: string): string {
  if (!taskId || taskId.includes('/') || taskId.includes('\\') || taskId === '.' || taskId === '..') throw new Error(`invalid taskId: ${taskId || '(empty)'}`);
  return path.join(tasksRoot(), taskId, 'agent-runtime');
}
const scopedRuntime = new AsyncLocalStorage<{ taskId: string; root: string }>();
const safeChatId = /^[A-Za-z0-9_-]{1,64}$/;
const safeRevision = /^[a-f0-9]{64}$/;

function runtimeRoot(taskId: string): string {
  const scope = scopedRuntime.getStore();
  return scope?.taskId === taskId ? scope.root : baseRuntimeRoot(taskId);
}

export function scopedAgentProviderHome(taskId: string, provider: string): string | null {
  const scope = scopedRuntime.getStore();
  return scope?.taskId === taskId ? path.join(scope.root, 'homes', provider) : null;
}

export function taskAgentSkillRoot(taskId: string): string {
  return path.join(runtimeRoot(taskId), 'skills');
}

export function deleteChatAgentRuntime(taskId: string, chatId: string): void {
  if (!safeChatId.test(chatId)) throw new Error('invalid Agent Chat runtime identity');
  fs.rmSync(path.join(baseRuntimeRoot(taskId), 'chats', chatId), { recursive: true, force: true });
}

export async function withChatAgentRuntime<T>(payload: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
  const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
  const chatId = typeof payload.chatId === 'string' ? payload.chatId : '';
  const input = payload.taskAgentRuntime as { chatScoped?: unknown; revision?: unknown } | null | undefined;
  const requested = input?.chatScoped === true;
  if (!safeChatId.test(chatId) || !taskId) {
    if (requested) throw new Error('invalid Agent Chat runtime identity');
    return run();
  }
  const chatRoot = path.join(baseRuntimeRoot(taskId), 'chats', chatId);
  const marker = path.join(chatRoot, 'current');
  let revision = '';
  if (requested) {
    revision = typeof input?.revision === 'string' ? input.revision : '';
    if (!safeRevision.test(revision)) throw new Error('invalid Agent Chat asset revision');
  } else {
    try { revision = fs.readFileSync(marker, 'utf8').trim(); } catch { return run(); }
    if (!safeRevision.test(revision)) return run();
  }
  return scopedRuntime.run({ taskId, root: path.join(chatRoot, revision) }, async () => {
    if (requested) {
      materializeTaskAgentRuntime(taskId, input);
      const temporary = `${marker}.${randomUUID()}`;
      fs.writeFileSync(temporary, revision, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, marker);
    }
    return run();
  });
}

function parseRuntime(input: unknown): { manifest: RuntimeManifest; files: AgentAssetFile[] } | null {
  if (input == null) return null;
  if (!input || typeof input !== 'object') throw new Error('taskAgentRuntime must be an object');
  const raw = input as Record<string, unknown>;
  const agentConfigId = raw.agentConfigId == null ? null : Number(raw.agentConfigId);
  if (agentConfigId != null && (!Number.isSafeInteger(agentConfigId) || agentConfigId <= 0)) throw new Error('invalid taskAgentRuntime.agentConfigId');
  const revision = typeof raw.revision === 'string' ? raw.revision.trim() : '';
  if (!revision || revision.length > 128) throw new Error('invalid taskAgentRuntime.revision');
  if (raw.files === undefined && !Array.isArray(raw.skills)) throw new Error('invalid taskAgentRuntime.skills');
  const valid = raw.files === undefined
    ? validateAssetBundle('', agentAssetFiles({ skills: raw.skills as AgentAssetFile[] }))
    : validateAssetBundle(raw.agentsMd, raw.files);
  const files = raw.files === undefined ? valid.files : [{ path: 'AGENTS.md', content: valid.agentsMd }, ...valid.files];
  return { manifest: { agentConfigId, revision, contentHash: createHash('sha256').update(JSON.stringify(files)).digest('hex') }, files };
}

function readManifest(root: string): RuntimeManifest | null {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')) as RuntimeManifest; }
  catch { return null; }
}

function entryExists(target: string): boolean {
  try { fs.lstatSync(target); return true; } catch { return false; }
}

function replaceTaskOverlay(root: string, staging: string, backup: string): void {
  // The Task's legacy overlay and the independent Chat snapshots share a parent.
  // Keep the Chat directory and its live Provider homes at the same paths throughout replacement.
  fs.mkdirSync(backup, { mode: 0o700 });
  const installed: string[] = [];
  try {
    for (const entry of ['files', 'skills', 'manifest.json']) {
      const target = path.join(root, entry);
      if (entryExists(target)) fs.renameSync(target, path.join(backup, entry));
      fs.renameSync(path.join(staging, entry), target);
      installed.push(target);
    }
  } catch (error) {
    for (const target of installed) fs.rmSync(target, { recursive: true, force: true });
    for (const entry of fs.readdirSync(backup)) fs.renameSync(path.join(backup, entry), path.join(root, entry));
    fs.rmdirSync(backup);
    throw error;
  }
}

export function materializeTaskAgentRuntime(taskId: string, input: unknown): void {
  const runtime = parseRuntime(input);
  if (!runtime) return;
  const root = runtimeRoot(taskId);
  const current = readManifest(root);
  if (current?.agentConfigId === runtime.manifest.agentConfigId
    && current.revision === runtime.manifest.revision && current.contentHash === runtime.manifest.contentHash) return;
  if (current && scopedRuntime.getStore()?.root === root) throw new Error('Agent Chat asset revision content changed');
  fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
  const suffix = randomUUID();
  const staging = `${root}.stage-${suffix}`, backup = `${root}.backup-${suffix}`;
  fs.mkdirSync(path.join(staging, 'files'), { recursive: true, mode: 0o700 });
  let installed = false;
  try {
    for (const file of runtime.files) {
      const target = path.join(staging, 'files', ...file.path.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, assetBytes(file), { mode: 0o600 });
    }
    // Legacy skill readers keep their stable path; all assets live in files/.
    const skillsSource = path.join(staging, 'files', 'skills');
    if (fs.existsSync(skillsSource) && fs.statSync(skillsSource).isDirectory()) fs.symlinkSync('files/skills', path.join(staging, 'skills'), 'dir');
    else fs.mkdirSync(path.join(staging, 'skills'), { mode: 0o700 });
    fs.writeFileSync(path.join(staging, 'manifest.json'), `${JSON.stringify(runtime.manifest)}\n`, { mode: 0o600 });
    if (scopedRuntime.getStore()?.root !== root && entryExists(path.join(root, 'chats'))) {
      replaceTaskOverlay(root, staging, backup);
    } else {
      if (entryExists(root)) fs.renameSync(root, backup);
      fs.renameSync(staging, root);
    }
    installed = true;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (!entryExists(root) && entryExists(backup)) fs.renameSync(backup, root);
    throw error;
  } finally {
    if (installed) {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(backup, { recursive: true, force: true });
    }
  }
}

export function taskAgentRuntimeActive(taskId: string): boolean {
  return readManifest(runtimeRoot(taskId)) != null;
}

export function syncTaskAgentSkillOverlay(taskId: string, providerHome: string, globalSkillsRoot: string): void {
  const root = runtimeRoot(taskId);
  const manifest = readManifest(root);
  if (!manifest) return;
  const target = path.join(providerHome, 'skills');
  const globalEntries = fs.existsSync(globalSkillsRoot) ? fs.readdirSync(globalSkillsRoot).sort() : [];
  try {
    const current = JSON.parse(fs.readFileSync(path.join(target, '.weacon-task-agent-runtime.json'), 'utf8')) as OverlayMarker;
    if (current.contentHash === manifest.contentHash && current.revision === manifest.revision
      && current.agentConfigId === manifest.agentConfigId
      && JSON.stringify(current.globalEntries) === JSON.stringify(globalEntries)) return;
  } catch { /* rebuild stale overlay */ }
  const suffix = randomUUID();
  const staging = path.join(providerHome, `.skills-overlay-${suffix}`);
  const backup = path.join(providerHome, `.skills-overlay-backup-${suffix}`);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    if (fs.existsSync(globalSkillsRoot)) {
      for (const entry of fs.readdirSync(globalSkillsRoot, { withFileTypes: true })) {
        fs.symlinkSync(path.join(globalSkillsRoot, entry.name), path.join(staging, entry.name), entry.isDirectory() ? 'dir' : 'file');
      }
    }
    const runtimeSkills = path.join(root, 'skills');
    if (fs.existsSync(runtimeSkills)) {
      for (const entry of fs.readdirSync(runtimeSkills, { withFileTypes: true })) {
        const destination = path.join(staging, entry.name);
        fs.rmSync(destination, { recursive: true, force: true });
        fs.cpSync(path.join(runtimeSkills, entry.name), destination, { recursive: true, force: true });
      }
    }
    fs.writeFileSync(path.join(staging, '.weacon-task-agent-runtime.json'), `${JSON.stringify({ ...manifest, globalEntries })}\n`, { mode: 0o600 });
    if (entryExists(target)) fs.renameSync(target, backup);
    fs.renameSync(staging, target);
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (!entryExists(target) && entryExists(backup)) fs.renameSync(backup, target);
    throw error;
  }
}
