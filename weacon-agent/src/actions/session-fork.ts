import crypto from 'node:crypto';
import { captureUserReferencesForFork, discardForkUserReferences, forkUserReferenceRoot, resolveUserSessionMention, type ForkUserReferenceMapping, type ForkUserReferenceSelection } from './user-session-references.js';
import fs from 'node:fs';
import path from 'node:path';
import { ensureChatSessionsRoot, resourcesRoot } from '../identity.js';
import { captureForkSource, forkToolBoundary, rewriteForkSnapshot, type ForkProvider } from './session-fork-snapshot.js';
import { chatSystemPromptSnapshotFile } from './chat-turn-context.js';

interface ForkInput {
  chatId: string;
  newChatId: string;
  taskId: string;
  sessionId: string;
  newSessionId: string;
  provider: ForkProvider;
  source: string;
  target: string;
  codexHome?: string;
  resourceMappings: Array<[string, string]>;
  userReferenceMappings?: ForkUserReferenceSelection[];
}
interface ForkResult {
  chatId: string;
  sessionId: string;
  snapshotVersion: 1;
  snapshotAt: string;
  resourceMappings: Array<{ sourceResourceId: string; targetResourceId: string }>;
  userReferenceMappings: ForkUserReferenceMapping[];
}
interface Receipt {
  scope: string;
  state: 'preparing' | 'ready' | 'failed';
  result: ForkResult;
  userReferenceSelection?: ForkUserReferenceSelection[];
}
const pending = new Map<string, { scope: string; promise: Promise<ForkResult> }>();

function entryExists(file: string): boolean {
  try { fs.lstatSync(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Both idle and active chats enter this exact snapshot/repair/publish path. */
export function forkNativeSession(input: ForkInput): Promise<ForkResult> {
  const { chatId, newChatId, taskId, sessionId, newSessionId, provider } = input;
  const scope = JSON.stringify([chatId, newChatId, taskId, sessionId, newSessionId, provider]);
  const existing = pending.get(input.target);
  if (existing) return existing.scope === scope ? existing.promise : Promise.reject(new Error('fork identity conflict'));
  const promise = prepareFork(input, scope).finally(() => pending.delete(input.target));
  pending.set(input.target, { scope, promise });
  return promise;
}

async function prepareFork(input: ForkInput, scope: string): Promise<ForkResult> {
  const root = path.join(ensureChatSessionsRoot(), input.newChatId);
  const receiptFile = path.join(root, 'fork.json');
  const stage = path.join(root, 'fork-staging');
  const resources = path.join(resourcesRoot(), input.newChatId);
  const sidecar = input.codexHome ? path.join(input.codexHome, 'weacon-subagents', `${input.newSessionId}.jsonl`) : null;
  const promptSnapshot = chatSystemPromptSnapshotFile(input.taskId, input.newChatId, input.provider);
  const children = path.join(path.dirname(input.target), input.newSessionId, 'subagents');
  const userReferencesRoot = forkUserReferenceRoot(input.taskId, input.newChatId);
  let userReferences: ReturnType<typeof captureUserReferencesForFork> | undefined;
  const nativeTemp = `${input.target}.weacon-fork.tmp`;
  let previous: Receipt | undefined;
  if (fs.existsSync(receiptFile)) previous = JSON.parse(fs.readFileSync(receiptFile, 'utf8')) as Receipt;
  if (previous && previous.scope !== scope) throw new Error('fork identity conflict');
  let userReferenceSelection = previous?.userReferenceSelection ?? previous?.result.userReferenceMappings?.map(({ sourceReferenceId, targetReferenceId, userId }) => ({ sourceReferenceId, targetReferenceId, userId })) ?? input.userReferenceMappings;
  if (previous?.state === 'ready') {
    if (!fs.existsSync(input.target)) throw new Error('fork session no longer exists');
    if (previous.result.userReferenceMappings === undefined) {
      // Pre-User-reference Agents sealed no reference copies. Preserve that exact
      // empty snapshot on upgrade, rather than scanning today's source Chat.
      previous = { ...previous, userReferenceSelection: [], result: { ...previous.result, userReferenceMappings: [] } };
      const normalized = `${receiptFile}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(normalized, JSON.stringify(previous), { mode: 0o600 });
        fs.renameSync(normalized, receiptFile);
      } finally { fs.rmSync(normalized, { force: true }); }
    }
    for (const mapping of previous.result.userReferenceMappings ?? []) resolveUserSessionMention({ kind: 'user', userId: mapping.userId, referenceId: mapping.targetReferenceId }, { taskId: input.taskId, chatId: input.newChatId });
    return previous.result;
  }
  if (previous) {
    // No in-process job exists: recover an interrupted preparation. These paths
    // are derived from the validated scope, never from the receipt's contents.
    if (fs.existsSync(input.target)) {
      const targetStat = fs.lstatSync(input.target);
      const tempStat = fs.existsSync(nativeTemp) ? fs.lstatSync(nativeTemp) : null;
      if (!tempStat || targetStat.ino !== tempStat.ino || targetStat.dev !== tempStat.dev) throw new Error('fork target already exists');
      fs.rmSync(input.target, { force: true });
    }
    discardForkUserReferences(input.taskId, input.newChatId);
    fs.rmSync(resources, { recursive: true, force: true });
    fs.rmSync(children, { recursive: true, force: true });
    if (sidecar) fs.rmSync(sidecar, { force: true });
    fs.rmSync(promptSnapshot, { force: true });
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(nativeTemp, { force: true });
  } else if (fs.existsSync(userReferencesRoot) || fs.existsSync(input.target) || fs.existsSync(resources) || fs.existsSync(children) || entryExists(promptSnapshot) || (sidecar && fs.existsSync(sidecar))) {
    throw new Error('fork target already exists');
  }
  const result: ForkResult = {
    chatId: input.newChatId, sessionId: input.newSessionId, snapshotVersion: 1,
    snapshotAt: new Date().toISOString(),
    userReferenceMappings: [],
    resourceMappings: input.resourceMappings.map(([sourceResourceId, targetResourceId]) => ({ sourceResourceId, targetResourceId })),
  };
  const sources: Array<{ source: ReturnType<typeof captureForkSource>; file: string; kind: 'main' | 'sidecar' | 'child' | 'prompt' }> = [];
  let ownsTargets = false;
  let mainPublished = false;
  let promptPublished = false;
  const save = (state: Receipt['state']) => {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const temp = `${receiptFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ scope, state, result, userReferenceSelection } satisfies Receipt), { mode: 0o600 });
    fs.renameSync(temp, receiptFile);
  };
  try {
    // Capture all native byte ranges before the first await. Provider processes
    // can append freely; subsequent events never enter these snapshots.
    sources.push({ source: captureForkSource(input.source, 64 * 1024 * 1024), file: 'session.jsonl', kind: 'main' });
    if (!sources[0].source.byteSize) throw new Error('source session has no complete events');
    const sourcePrompt = chatSystemPromptSnapshotFile(input.taskId, input.chatId, input.provider);
    if (entryExists(sourcePrompt)) {
      sources.push({ source: captureForkSource(sourcePrompt), file: 'prompt.json', kind: 'prompt' });
    }
    if (input.codexHome) {
      const source = path.join(input.codexHome, 'weacon-subagents', `${input.sessionId}.jsonl`);
      if (fs.existsSync(source)) sources.push({ source: captureForkSource(source), file: 'sidecar.jsonl', kind: 'sidecar' });
    }
    const childRoot = path.join(path.dirname(input.source), input.sessionId, 'subagents');
    if (input.provider === 'claude-code' && fs.existsSync(childRoot)) {
      for (const entry of fs.readdirSync(childRoot, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith('agent-') && entry.name.endsWith('.jsonl')) {
          sources.push({ source: captureForkSource(path.join(childRoot, entry.name)), file: `children/${entry.name}`, kind: 'child' });
        }
      }
    }
    userReferences = captureUserReferencesForFork(input.taskId, input.chatId, input.newChatId, userReferenceSelection);
    result.userReferenceMappings = userReferences.mappings;
    userReferenceSelection = userReferences.mappings.map(({ sourceReferenceId, targetReferenceId, userId }) => ({ sourceReferenceId, targetReferenceId, userId }));
    const oldResources = path.join(resourcesRoot(), input.chatId);
    const names = fs.existsSync(oldResources) ? fs.readdirSync(oldResources) : [];
    const mappings = new Map(input.resourceMappings);
    const metadataNames = new Set<string>();
    // An image may become ready after Platform queried its resource rows but
    // before Agent captured the native prefix. Freeze those ready images too.
    for (const name of names.filter((name) => name.endsWith('.json'))) {
      const file = path.join(oldResources, name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('invalid fork resource');
      let meta: Record<string, unknown>;
      try { meta = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; }
      catch (error) { if (name.endsWith('.meta.json')) throw error; else continue; }
      if (!meta || typeof meta !== 'object') continue;
      const id = meta.resourceId;
      if (meta.chatId !== input.chatId || typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(id)) continue;
      if (name !== `${id}.meta.json` && (name !== `${id}.json` || names.includes(`${id}.meta.json`))) continue;
      metadataNames.add(name);
      if (meta.status === 'ready' && !mappings.has(id)) mappings.set(id, crypto.randomUUID());
    }
    const resourceMappings = [...mappings];
    result.resourceMappings = resourceMappings.map(([sourceResourceId, targetResourceId]) => ({ sourceResourceId, targetResourceId }));
    const entries = names.filter((entry) => !entry.endsWith('.part') && !entry.endsWith('.tmp') && resourceMappings.some(([id]) => entry.startsWith(`${id}.`)));
    save('preparing');
    ownsTargets = true;
    fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
    await userReferences.prepare(path.join(stage, 'user-references'));
    const replacements: Array<[string, string]> = [...userReferences.replacements, [input.sessionId, input.newSessionId], [input.chatId, input.newChatId], ...resourceMappings];
    for (const { source, file, kind } of sources) {
      const target = path.join(stage, file);
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const boundary = forkToolBoundary(input.provider, input.newSessionId);
      await rewriteForkSnapshot(source, target, replacements,
        kind === 'sidecar' ? (row) => ({ ...row, inheritedSnapshot: true }) : kind === 'prompt' ? (row) => {
          if (typeof row.prompt !== 'string') throw new Error('invalid static prompt snapshot');
          return row;
        } : boundary.transform,
        kind === 'sidecar' || kind === 'prompt' ? undefined : boundary.finish);
    }
    if (entries.length) {
      await fs.promises.mkdir(path.join(stage, 'resources'), { mode: 0o700 });
      for (const entry of entries) {
        const source = path.join(oldResources, entry);
        const stat = await fs.promises.lstat(source);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('invalid fork resource');
        let name = entry;
        for (const [from, to] of resourceMappings) if (name.startsWith(`${from}.`)) name = to + name.slice(from.length);
        const target = path.join(stage, 'resources', name);
        if (metadataNames.has(entry)) {
          let text = await fs.promises.readFile(source, 'utf8');
          for (const [from, to] of replacements) text = text.replaceAll(from, to);
          await fs.promises.writeFile(target, text, { mode: 0o600 });
        } else {
          await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
          await fs.promises.chmod(target, 0o600);
        }
      }
    }
    if (entries.length) await fs.promises.rename(path.join(stage, 'resources'), resources);
    if (sidecar && fs.existsSync(path.join(stage, 'sidecar.jsonl'))) {
      await fs.promises.mkdir(path.dirname(sidecar), { recursive: true, mode: 0o700 });
      await fs.promises.rename(path.join(stage, 'sidecar.jsonl'), sidecar);
    }
    if (fs.existsSync(path.join(stage, 'children'))) {
      await fs.promises.mkdir(path.dirname(children), { recursive: true, mode: 0o700 });
      await fs.promises.rename(path.join(stage, 'children'), children);
    }
    // The static Bot rules must be ready before a forked native session can resume.
    if (fs.existsSync(path.join(stage, 'prompt.json'))) {
      await fs.promises.mkdir(path.dirname(promptSnapshot), { recursive: true, mode: 0o700 });
      await fs.promises.copyFile(path.join(stage, 'prompt.json'), promptSnapshot, fs.constants.COPYFILE_EXCL);
      promptPublished = true;
    }
    userReferences.publish(path.join(stage, 'user-references'));
    // Publish the main session last. An existing native session is never replaced.
    // Native/global homes can live on a different mount from Weacon's temp root.
    await fs.promises.copyFile(path.join(stage, 'session.jsonl'), nativeTemp, fs.constants.COPYFILE_EXCL);
    await fs.promises.chmod(nativeTemp, 0o600);
    await fs.promises.link(nativeTemp, input.target);
    mainPublished = true;
    userReferences.validate();
    save('ready');
    return result;
  } catch (error) {
    if (ownsTargets) {
      discardForkUserReferences(input.taskId, input.newChatId);
      if (mainPublished) fs.rmSync(input.target, { force: true });
      fs.rmSync(resources, { recursive: true, force: true });
      fs.rmSync(children, { recursive: true, force: true });
      if (sidecar) fs.rmSync(sidecar, { force: true });
      if (promptPublished) fs.rmSync(promptSnapshot, { force: true });
      save('failed');
    }
    throw error;
  } finally {
    userReferences?.close();
    for (const { source } of sources) source.close();
    if (ownsTargets) {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(nativeTemp, { force: true });
    }
  }
}
