import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ActionResult } from './index.js';
import { renameSibling } from '../rename-sibling.js';
import { renameRepositoryFolder } from '../repositories/registry.js';
import { readDirectoryVersion } from './directory-version.js';

const MAX_CONTENT_BYTES = 1024 * 1024;
const MAX_BINARY_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_DIRECTORY_LIMIT = 500;
const MAX_DIRECTORY_LIMIT = 1000;

function decodeCursor(value: unknown): number {
  if (!value) return 0;
  try {
    const offset = Number.parseInt(Buffer.from(String(value), 'base64url').toString('utf8'), 10);
    if (Number.isSafeInteger(offset) && offset >= 0) return offset;
  } catch { /* handled below */ }
  throw new Error('file-read: invalid cursor');
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

function resolvePath(value: unknown, action: string): string {
  const requested = String(value ?? '');
  if (!requested || requested.includes('\0')) throw new Error(`${action}: invalid path`);
  if (requested === '~') return os.homedir();
  if (requested.startsWith('~/')) return path.resolve(os.homedir(), requested.slice(2));
  if (!path.isAbsolute(requested)) throw new Error(`${action}: path must be absolute or home-relative`);
  return path.resolve(requested);
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function enforceAllowedRoot(target: string, value: unknown, action: string, write = false): string {
  if (value == null) return target;
  const root = fs.realpathSync(resolvePath(value, action));
  if (fs.existsSync(target)) {
    const realTarget = fs.realpathSync(target);
    if (!isInside(root, realTarget)) throw new Error(`${action}: path escapes allowed root`);
    return realTarget;
  }
  // Both sides must be canonical before comparison: $HOME itself is commonly
  // a symlink on DevBox hosts (/home/user -> /workspace/home/user).
  let ancestor = write ? path.dirname(target) : target;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const realAncestor = fs.realpathSync(ancestor);
  if (!isInside(root, realAncestor)) throw new Error(`${action}: path escapes allowed root`);
  return target;
}

function textFileIdentity(stat: fs.Stats): string {
  return [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

function textEditVersion(stat: fs.Stats, bytes: Buffer): string {
  return createHash('sha256').update(textFileIdentity(stat)).update('\0').update(bytes).digest('hex');
}

function canUpdateTextFile(target: string, stat: fs.Stats): boolean {
  const uid = process.geteuid?.();
  if (!stat.isFile() || stat.nlink !== 1 || (uid !== undefined && stat.uid !== uid)
    || (stat.mode & 0o7000) !== 0 || (stat.mode & 0o222) === 0) return false;
  try {
    fs.accessSync(target, fs.constants.W_OK);
    fs.accessSync(path.dirname(target), fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function updateExistingText(payload: Record<string, unknown>): ActionResult {
  const type = 'file-write';
  if (typeof payload.path !== 'string' || !path.isAbsolute(payload.path)
    || typeof payload.editVersion !== 'string' || !/^[a-f0-9]{64}$/.test(payload.editVersion)
    || typeof payload.content !== 'string' || payload.content.includes('\0')
    || Buffer.byteLength(payload.content) > MAX_CONTENT_BYTES) {
    return { ok: false, type, error: '文件保存参数无效或内容超过 1 MiB' };
  }

  const requested = resolvePath(payload.path, type);
  const changed = (): ActionResult => ({ ok: false, type, code: 'FILE_CHANGED', error: '文件已在开发机上变更，请重新打开文件后再保存' });
  const readOnly = (): ActionResult => ({ ok: false, type, code: 'FILE_READ_ONLY', error: '此文件或其所在目录不允许通过面板保存' });
  try {
    const target = fs.realpathSync(enforceAllowedRoot(requested, payload.allowedRoot, type));
    const stat = fs.lstatSync(target);
    if (!canUpdateTextFile(target, stat) || stat.size > MAX_CONTENT_BYTES) return readOnly();
    const source = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (textFileIdentity(fs.fstatSync(source)) !== textFileIdentity(stat)) return changed();
      const current = Buffer.alloc(stat.size);
      const bytesRead = fs.readSync(source, current, 0, current.length, 0);
      if (bytesRead !== current.length || textEditVersion(stat, current) !== payload.editVersion) return changed();
      if (current.includes(0) || !current.equals(Buffer.from(current.toString('utf8'), 'utf8'))) return readOnly();
    } finally {
      fs.closeSync(source);
    }

    const content = Buffer.from(payload.content, 'utf8');
    const temporary = path.join(path.dirname(target), `.weacon-edit-${randomUUID()}.tmp`);
    const handle = fs.openSync(temporary, 'wx', 0o600);
    let renamed = false;
    try {
      const created = fs.fstatSync(handle);
      if (created.uid !== stat.uid || created.gid !== stat.gid) fs.fchownSync(handle, stat.uid, stat.gid);
      fs.writeFileSync(handle, content);
      fs.fchmodSync(handle, stat.mode & 0o777);
      fs.fsyncSync(handle);
      if (fs.realpathSync(requested) !== target || textFileIdentity(fs.lstatSync(target)) !== textFileIdentity(stat)) return changed();
      fs.renameSync(temporary, target);
      renamed = true;
      return { ok: true, type, result: { saved: true, editVersion: textEditVersion(fs.fstatSync(handle), content) } };
    } finally {
      fs.closeSync(handle);
      if (!renamed) {
        try { fs.unlinkSync(temporary); } catch { /* best effort */ }
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return changed();
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return readOnly();
    throw error;
  }
}

/** Internal generic text-file/directory read. Browser callers must apply their own path allowlist. */
export function fileRead(payload: Record<string, unknown>): ActionResult {
  const type = 'file-read';
  try {
    const target = enforceAllowedRoot(resolvePath(payload.path, type), payload.allowedRoot, type);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true, type, result: { exists: false, kind: 'missing' } };
      }
      throw error;
    }
    if (stat.isDirectory()) {
      const directoryVersion = readDirectoryVersion(target);
      const requestedLimit = Math.trunc(Number(payload.limit)) || DEFAULT_DIRECTORY_LIMIT;
      const limit = Math.min(MAX_DIRECTORY_LIMIT, Math.max(1, requestedLimit));
      const offset = decodeCursor(payload.cursor);
      const entries: Array<{ name: string; kind: 'directory' | 'symlink' | 'file' }> = [];
      let truncated = false;
      const directory = fs.opendirSync(target);
      try {
        let skipped = 0;
        while (true) {
          const entry = directory.readSync();
          if (!entry) break;
          if (skipped < offset) {
            skipped += 1;
            continue;
          }
          if (entries.length === limit) {
            truncated = true;
            break;
          }
          entries.push({
          name: entry.name,
          kind: entry.isDirectory() ? 'directory' as const : entry.isSymbolicLink() ? 'symlink' as const : 'file' as const,
          });
        }
      } finally {
        try { directory.closeSync(); } catch { /* readSync can close an exhausted directory */ }
      }
      entries.sort((left, right) => left.name.localeCompare(right.name, 'en'));
      return {
        ok: true,
        type,
        result: {
          exists: true,
          kind: 'directory',
          entries,
          directoryVersion,
          directoryChanged: directoryVersion !== readDirectoryVersion(target),
          nextCursor: truncated ? encodeCursor(offset + entries.length) : undefined,
          truncated,
        },
      };
    }
    if (!stat.isFile()) return { ok: false, type, error: `${type}: path is not a file or directory` };
    if (payload.encoding === 'base64') {
      const offset = Math.trunc(Number(payload.offset ?? 0));
      const requestedLength = Math.trunc(Number(payload.length ?? MAX_BINARY_CHUNK_BYTES));
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > stat.size) {
        return { ok: false, type, error: `${type}: invalid binary offset` };
      }
      const length = Math.min(
        MAX_BINARY_CHUNK_BYTES,
        Math.max(1, requestedLength || MAX_BINARY_CHUNK_BYTES),
        stat.size - offset,
      );
      const handle = fs.openSync(target, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const bytesRead = fs.readSync(handle, buffer, 0, length, offset);
        return {
          ok: true,
          type,
          result: {
            exists: true,
            kind: 'file',
            dataBase64: buffer.subarray(0, bytesRead).toString('base64'),
            size: stat.size,
            offset,
            contentLength: bytesRead,
            eof: offset + bytesRead >= stat.size,
          },
        };
      } finally {
        fs.closeSync(handle);
      }
    }
    const handle = fs.openSync(target, 'r');
    try {
      const length = Math.min(stat.size, MAX_CONTENT_BYTES);
      const content = Buffer.alloc(length);
      const bytesRead = fs.readSync(handle, content, 0, length, 0);
      const preview = content.subarray(0, bytesRead);
      if (preview.includes(0)) {
        return { ok: true, type, result: { exists: true, kind: 'file', binary: true, size: stat.size } };
      }
      const text = preview.toString('utf8');
      let editVersion: string | undefined;
      if (payload.includeEditVersion === true && bytesRead === stat.size
        && textFileIdentity(fs.fstatSync(handle)) === textFileIdentity(stat)
        && preview.equals(Buffer.from(text, 'utf8')) && canUpdateTextFile(fs.realpathSync(target), stat)) {
        editVersion = textEditVersion(stat, preview);
      }
      return {
        ok: true,
        type,
        result: {
          exists: true,
          kind: 'file',
          content: text,
          size: stat.size,
          ...(stat.size > bytesRead ? { truncated: true } : {}),
          ...(payload.includeEditVersion === true ? { textUpdates: 1, editVersion } : {}),
        },
      };
    } finally {
      fs.closeSync(handle);
    }
  } catch (error) {
    return { ok: false, type, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Internal generic atomic text-file write. Browser callers must apply their own path allowlist. */
export function fileWrite(payload: Record<string, unknown>): ActionResult {
  const type = 'file-write';
  try {
    if (payload.repositoryName !== undefined) {
      if (payload.operation !== 'rename' || typeof payload.repositoryName !== 'string' || typeof payload.name !== 'string') {
        throw new Error('仓库目录改名参数无效');
      }
      const result = renameRepositoryFolder(payload.repositoryName, payload.name);
      return { ok: true, type, result: { saved: true, operation: 'rename', ...result } };
    }
    if (payload.operation === 'update-text') return updateExistingText(payload);
    if (payload.operation != null && payload.operation !== 'write') {
      const operation = payload.operation;
      if (!['create', 'rename', 'delete'].includes(String(operation))) throw new Error('未知文件操作');
      if (!payload.allowedRoot) throw new Error('文件操作必须指定工作区');
      const root = fs.realpathSync(resolvePath(payload.allowedRoot, type));
      const requested = resolvePath(payload.path, type);
      // Resolve the parent, never the leaf: deleting a link must not delete its target.
      const parent = fs.realpathSync(path.dirname(requested));
      const target = path.join(parent, path.basename(requested));
      if (!isInside(root, target) || target === root) throw new Error('文件路径越过工作区');
      if (operation === 'create') {
        fs.writeFileSync(target, '', { flag: 'wx', mode: 0o600 });
      } else if (operation === 'delete') {
        const stat = fs.lstatSync(target);
        fs.rmSync(target, { recursive: stat.isDirectory(), force: false });
      } else {
        const name = payload.name;
        if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new Error('文件名无效');
        renameSibling(target, name);
      }
      return { ok: true, type, result: { saved: true, operation } };
    }
    const target = enforceAllowedRoot(resolvePath(payload.path, type), payload.allowedRoot, type, true);
    if (typeof payload.content !== 'string') return { ok: false, type, error: `${type}: content must be a string` };
    if (Buffer.byteLength(payload.content) > MAX_CONTENT_BYTES) {
      return { ok: false, type, error: `${type}: content exceeds 1 MiB` };
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.weacon-${process.pid}-${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, payload.content, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temporary, target);
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
    }
    return { ok: true, type, result: { saved: true } };
  } catch (error) {
    return { ok: false, type, error: error instanceof Error ? error.message : String(error) };
  }
}
