import 'server-only';
import type { SessionIdentity } from '../auth';
import { requireDevboxUse } from './access';
import { dispatchAction, getAgent } from './registry';

export interface AgentFileQuery {
  rootId?: string;
  path?: string;
  recursive?: boolean;
  query?: string;
  kinds?: Array<'file' | 'directory' | 'symlink'>;
  includeHidden?: boolean;
  maxDepth?: number;
  limit?: number;
  cursor?: string;
}

export interface AgentFileEntry {
  id: string;
  name: string;
  path: string;
  relativePath: string;
  type: 'file' | 'directory' | 'symlink';
  size?: number;
  modifiedAt?: string;
  extension?: string;
  symlinkTarget?: string;
  symlinkTargetType?: 'file' | 'directory';
  symlinkAccessible?: boolean;
}

export interface AgentFileResult {
  root: { id: string; label: string };
  path: string;
  entries: AgentFileEntry[];
  nextCursor?: string;
  truncated: boolean;
  directoryVersion?: string;
  directoryChanged?: boolean;
}

export interface AgentFileContent {
  root: { id: string; label: string };
  path: string;
  content: string;
  size: number;
  truncated: boolean;
}

export interface AgentBinaryContent {
  root: { id: string; label: string };
  path: string;
  dataBase64: string;
  mimeType: string;
  size: number;
  offset: number;
  contentLength: number;
  eof: boolean;
  truncated: boolean;
}

export interface AgentFileBinaryChunk {
  exists: boolean;
  kind: 'file';
  dataBase64: string;
  size: number;
  offset: number;
  contentLength: number;
  eof: boolean;
}

type FileAccess = string | SessionIdentity;

async function requireFileAccess(access: FileAccess, agentId: string) {
  if (typeof access !== 'string') return requireDevboxUse(agentId, access);
  const agent = await getAgent(agentId);
  if (!agent || agent.owner_sso_id !== access) throw new Error('DevBox 不存在');
  return agent;
}

async function ownedFileDispatch(access: FileAccess, agentId: string, payload: Record<string, unknown>) {
  await requireFileAccess(access, agentId);
  const dispatch = await dispatchAction(agentId, { type: 'file-list', payload });
  const body = (dispatch.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
  if (!dispatch.ok || body.ok !== true || !body.result) {
    throw new Error(body.error ?? `file-list failed (status ${dispatch.status})`);
  }
  return body.result;
}

async function ownedContentDispatch(
  access: FileAccess,
  agentId: string,
  type: 'file-read' | 'file-write',
  payload: Record<string, unknown>,
  options?: { persist?: boolean; directOnly?: boolean },
) {
  const agent = await requireFileAccess(access, agentId);
  if (options?.directOnly && agent.device_type === 'local') {
    throw new Error('Local Device 暂不支持文件下载');
  }
  const dispatch = await dispatchAction(agentId, { type, payload }, { persist: options?.persist });
  const body = (dispatch.body ?? {}) as { ok?: boolean; result?: unknown; error?: string; code?: string };
  if (!dispatch.ok || body.ok !== true || !body.result) {
    const error = new Error(body.error ?? `${type} failed (status ${dispatch.status})`);
    if (body.code === 'FILE_CHANGED') throw Object.assign(error, { status: 409 });
    if (body.code === 'FILE_READ_ONLY') throw Object.assign(error, { status: 403 });
    throw error;
  }
  return body.result;
}

export async function listAgentFileRoots(access: FileAccess, agentId: string): Promise<Array<{ id: string; label: string; writable: boolean }>> {
  const result = await ownedFileDispatch(access, agentId, { operation: 'roots' }) as { roots?: Array<{ id: string; label: string; writable: boolean }> };
  return result.roots ?? [];
}

/** Owner-scoped shared dispatch used by both DevBox files and Codex mentions. */
export async function queryAgentFiles(access: FileAccess, agentId: string, query: AgentFileQuery): Promise<AgentFileResult> {
  return ownedFileDispatch(access, agentId, { operation: 'list', ...query }) as Promise<AgentFileResult>;
}

export async function readAgentFile(
  access: FileAccess,
  agentId: string,
  path: string,
  limit?: number,
): Promise<AgentFileContent> {
  return ownedFileDispatch(access, agentId, { operation: 'read', rootId: 'weacon-home', path, limit }) as Promise<AgentFileContent>;
}

interface AgentTextFile {
  exists: boolean;
  kind: 'missing' | 'file' | 'directory';
  content?: string;
  size?: number;
  binary?: boolean;
  truncated?: boolean;
  editVersion?: string;
  textUpdates?: number;
}

export async function readAgentTextFile(
  access: FileAccess,
  agentId: string,
  path: string,
  allowedRoot?: string,
  includeEditVersion?: true,
): Promise<AgentTextFile> {
  return ownedContentDispatch(access, agentId, 'file-read', { path, allowedRoot, includeEditVersion }) as Promise<AgentTextFile>;
}

export async function readAgentFileDirectory(ownerSsoId: string, agentId: string, path: string, cursor?: string) {
  return await ownedContentDispatch(ownerSsoId, agentId, 'file-read', { path, cursor }, { persist: false }) as {
    kind: 'file' | 'directory' | 'missing';
    entries?: Array<{ name: string; kind: 'file' | 'directory' | 'symlink' }>;
    nextCursor?: string;
    truncated?: boolean;
    directoryVersion?: string;
    directoryChanged?: boolean;
  };
}

export async function readAgentFileBinaryChunk(
  access: FileAccess,
  agentId: string,
  path: string,
  allowedRoot?: string,
  offset = 0,
  length = 1024 * 1024,
  allowReverse = false,
): Promise<AgentFileBinaryChunk> {
  return ownedContentDispatch(access, agentId, 'file-read', {
    path,
    allowedRoot,
    encoding: 'base64',
    offset,
    length,
  }, { persist: false, directOnly: !allowReverse }) as Promise<AgentFileBinaryChunk>;
}

export async function writeAgentTextFile(
  access: FileAccess,
  agentId: string,
  path: string,
  content: string,
  allowedRoot?: string,
): Promise<{ saved: boolean }> {
  return ownedContentDispatch(access, agentId, 'file-write', { path, content, allowedRoot }) as Promise<{ saved: boolean }>;
}

export async function updateAgentTextFile(ownerSsoId: string, agentId: string, path: string, content: string, editVersion: string) {
  return await ownedContentDispatch(ownerSsoId, agentId, 'file-write', {
    operation: 'update-text', path, content, editVersion,
  }, { persist: false }) as { saved: true; editVersion: string };
}

export async function readAgentBinaryChunk(
  access: FileAccess,
  agentId: string,
  path: string,
  offset = 0,
  length = 1024 * 1024,
): Promise<AgentBinaryContent> {
  return ownedFileDispatch(access, agentId, {
    operation: 'read',
    rootId: 'weacon-home',
    path,
    encoding: 'base64',
    offset,
    length,
  }) as Promise<AgentBinaryContent>;
}
