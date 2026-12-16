import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { weaconHome, ensureWeaconHome } from '../identity.js';
import { sendCallback } from '../callback.js';
import type { ActionResult } from './index.js';
import { cancelSearch, exclusionMatcher, finishSearch, SearchCache, startSearch } from './file-search-runtime.js';
import { readDirectoryVersion } from './directory-version.js';

type EntryKind = 'file' | 'directory' | 'symlink';

interface FileRoot {
  id: string;
  label: string;
  localPath: string;
}

interface FileEntry {
  id: string;
  name: string;
  path: string;
  relativePath: string;
  type: EntryKind;
  size?: number;
  modifiedAt?: string;
  extension?: string;
  symlinkTarget?: string;
  symlinkTargetType?: 'file' | 'directory';
  symlinkAccessible?: boolean;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const DEFAULT_SEARCH_DEPTH = 20;
const MAX_SEARCH_DEPTH = 50;
const MAX_SCANNED_ENTRIES = 20_000;
const DEFAULT_READ_LIMIT = 512 * 1024;
const MAX_READ_LIMIT = 1024 * 1024;
const MAX_BINARY_CHUNK_BYTES = 1024 * 1024;
const BINARY_PREVIEW_MIME_TYPES = new Map([
  ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.pdf', 'application/pdf'],
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.ogg', 'audio/ogg'],
  ['.wav', 'audio/wav'],
  ['.mp4', 'video/mp4'],
  ['.ogv', 'video/ogg'],
  ['.webm', 'video/webm'],
]);

function validBinaryPreview(content: Buffer, mimeType: string): boolean {
  if (mimeType === 'application/pdf') return content.subarray(0, 5).toString('ascii') === '%PDF-';
  if (mimeType === 'image/svg+xml') {
    const prefix = content.subarray(0, Math.min(content.length, 4096)).toString('utf8').trimStart();
    return !prefix.includes('\0') && !/<!doctype/i.test(prefix) && /^(?:<\?xml[\s\S]*?\?>\s*)?<svg(?:\s|>)/i.test(prefix);
  }
  return true;
}

function configuredRoots(): FileRoot[] {
  ensureWeaconHome();
  const roots: FileRoot[] = [{ id: 'weacon-home', label: 'Weacon Home', localPath: weaconHome() }];
  const configured = String(process.env.WEACON_FILE_ROOTS ?? '').trim();
  for (const raw of configured.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const separator = item.indexOf('=');
    if (separator <= 0) continue;
    const id = item.slice(0, separator).trim();
    const localPath = item.slice(separator + 1).trim();
    if (!/^[A-Za-z0-9._-]+$/.test(id) || !localPath) continue;
    const expanded = localPath === '~'
      ? path.dirname(weaconHome())
      : localPath.startsWith('~/')
        ? path.join(path.dirname(weaconHome()), localPath.slice(2))
        : localPath;
    const resolved = path.resolve(expanded);
    if (!roots.some((root) => root.id === id)) {
      roots.push({ id, label: id, localPath: resolved });
    }
  }
  return roots;
}

function safeRelativePath(value: unknown): string {
  const raw = String(value ?? '').replaceAll('\\', '/');
  if (!raw || raw === '.') return '';
  if (raw.startsWith('/') || raw.includes('\0')) throw new Error('file-list: path must be root-relative');
  const normalized = path.posix.normalize(raw).replace(/^\.\//, '').replace(/\/$/, '');
  if (normalized === '..' || normalized.startsWith('../')) throw new Error('file-list: path escapes root');
  return normalized;
}

function resolveInsideRoot(root: FileRoot, relativePath: string): string {
  const rootReal = fs.realpathSync(root.localPath);
  const candidate = path.resolve(rootReal, ...relativePath.split('/').filter(Boolean));
  const candidateReal = fs.realpathSync(candidate);
  if (candidateReal !== rootReal && !candidateReal.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error('file-list: resolved path escapes root');
  }
  return candidateReal;
}

function entryKind(dirent: fs.Dirent): EntryKind {
  if (dirent.isSymbolicLink()) return 'symlink';
  if (dirent.isDirectory()) return 'directory';
  return 'file';
}

function fuzzyScore(value: string, query: string, fuzzy = true): number | null {
  if (!query) return 0;
  const haystack = value.toLocaleLowerCase();
  const needle = query.toLocaleLowerCase();
  const exact = haystack.indexOf(needle);
  if (exact >= 0) return exact + (haystack.length - needle.length) / 1000;
  if (!fuzzy) return null;
  let cursor = 0;
  let gap = 0;
  for (const char of needle) {
    const found = haystack.indexOf(char, cursor);
    if (found < 0) return null;
    gap += found - cursor;
    cursor = found + 1;
  }
  return 1000 + gap + haystack.length / 1000;
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

function decodeCursor(cursor: unknown): number {
  if (!cursor) return 0;
  try {
    const value = Number.parseInt(Buffer.from(String(cursor), 'base64url').toString('utf8'), 10);
    return Number.isFinite(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function describeEntry(
  absolutePath: string,
  rootRelativePath: string,
  requestRelativePath: string,
  kind: EntryKind,
  rootReal: string,
): Promise<FileEntry> {
  let stat: fs.Stats | null = null;
  try {
    stat = await fs.promises.lstat(absolutePath);
  } catch {
    // A file can disappear between readdir and stat. Keep the directory entry.
  }
  const name = path.posix.basename(rootRelativePath);
  let symlink: Pick<FileEntry, 'symlinkTarget' | 'symlinkTargetType' | 'symlinkAccessible'> = {};
  if (kind === 'symlink') {
    try {
      const targetReal = await fs.promises.realpath(absolutePath);
      if (targetReal === rootReal || targetReal.startsWith(`${rootReal}${path.sep}`)) {
        const targetStat = await fs.promises.stat(targetReal);
        const targetType = targetStat.isDirectory() ? 'directory' : targetStat.isFile() ? 'file' : undefined;
        symlink = {
          symlinkAccessible: targetType != null,
          symlinkTarget: path.relative(rootReal, targetReal).split(path.sep).join('/') || '.',
          symlinkTargetType: targetType,
        };
      } else {
        symlink = { symlinkAccessible: false };
      }
    } catch {
      symlink = { symlinkAccessible: false };
    }
  }
  return {
    id: `${kind}:${rootRelativePath}`,
    name,
    path: rootRelativePath,
    relativePath: requestRelativePath,
    type: kind,
    size: stat?.isFile() ? stat.size : undefined,
    modifiedAt: stat ? stat.mtime.toISOString() : undefined,
    extension: kind === 'file' ? path.posix.extname(name) || undefined : undefined,
    ...symlink,
  };
}

interface Candidate {
  absolutePath: string;
  rootRelativePath: string;
  requestRelativePath: string;
  kind: EntryKind;
  score: number;
}

const searchCache = new SearchCache<{ candidates: Candidate[]; scanTruncated: boolean }>();
const searchPages = new SearchCache<{ key: string; candidates: Candidate[]; scanTruncated: boolean }>(120_000);

async function collectCandidates(args: {
  absoluteBase: string;
  rootRelativeBase: string;
  recursive: boolean;
  query: string;
  includeHidden: boolean;
  kinds: Set<EntryKind>;
  maxDepth: number;
  exclude?: string[];
  signal?: AbortSignal;
  exhaustive?: boolean;
}): Promise<{ candidates: Candidate[]; scanTruncated: boolean }> {
  const candidates: Candidate[] = [];
  let scanned = 0;
  let scanTruncated = false;
  let depthTruncated = false;
  const excluded = exclusionMatcher(args.exclude ?? []);
  const visit = async (absoluteDir: string, relativeDir: string, depth: number): Promise<void> => {
    if (scanTruncated) return;
    args.signal?.throwIfAborted();
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(absoluteDir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`file-list: cannot read directory: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const dirent of entries) {
      args.signal?.throwIfAborted();
      scanned += 1;
      // Single-directory browsing must remain complete across pages, even for
      // directories larger than the recursive search budget.
      if (args.recursive && !args.exhaustive && scanned > MAX_SCANNED_ENTRIES) {
        scanTruncated = true;
        return;
      }
      if (!args.includeHidden && dirent.name.startsWith('.')) continue;
      const kind = entryKind(dirent);
      const requestRelativePath = relativeDir ? `${relativeDir}/${dirent.name}` : dirent.name;
      if (excluded(requestRelativePath)) continue;
      const rootRelativePath = args.rootRelativeBase
        ? `${args.rootRelativeBase}/${requestRelativePath}`
        : requestRelativePath;
      const score = fuzzyScore(dirent.name, args.query);
      if (score != null && args.kinds.has(kind)) {
        candidates.push({
          absolutePath: path.join(absoluteDir, dirent.name),
          rootRelativePath,
          requestRelativePath,
          kind,
          score,
        });
      }
      if (args.recursive && kind === 'directory' && depth < args.maxDepth) {
        await visit(path.join(absoluteDir, dirent.name), requestRelativePath, depth + 1);
      } else if (args.recursive && kind === 'directory' && depth >= args.maxDepth) {
        // A depth limit is also an incomplete scan; continue visiting siblings.
        depthTruncated = true;
      }
    }
  };
  await visit(args.absoluteBase, '', 0);
  return { candidates, scanTruncated: scanTruncated || depthTruncated };
}

/** Generic, read-only DevBox file listing/search action rooted in configured virtual roots. */
export async function fileList(payload: Record<string, unknown>, search?: { signal: AbortSignal; exhaustive?: boolean }): Promise<ActionResult> {
  const type = 'file-list';
  const operation = String(payload.operation ?? 'list');
  const roots = configuredRoots();
  if (operation === 'roots') {
    return {
      ok: true,
      type,
      result: { roots: roots.map((root) => ({ id: root.id, label: root.label, writable: true })) },
    };
  }
  const rootId = String(payload.rootId ?? 'weacon-home').trim();
  const root = roots.find((item) => item.id === rootId);
  if (!root) return { ok: false, type, error: `file-list: unknown rootId: ${rootId}` };

  try {
    const relativeBase = safeRelativePath(payload.path);
    const rootReal = fs.realpathSync(root.localPath);
    const absoluteBase = resolveInsideRoot(root, relativeBase);
    if (operation === 'read') {
      const stat = await fs.promises.stat(absoluteBase);
      if (!stat.isFile()) return { ok: false, type, error: 'file-list: path is not a file' };
      if (payload.encoding === 'base64') {
        const mimeType = BINARY_PREVIEW_MIME_TYPES.get(path.extname(absoluteBase).toLowerCase());
        if (!mimeType) return { ok: false, type, error: 'file-list: unsupported binary preview type' };
        const offset = Math.trunc(Number(payload.offset ?? 0));
        const requestedLength = Math.trunc(Number(payload.length ?? MAX_BINARY_CHUNK_BYTES));
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= stat.size) {
          return { ok: false, type, error: 'file-list: invalid binary preview offset' };
        }
        const length = Math.min(MAX_BINARY_CHUNK_BYTES, Math.max(1, requestedLength || MAX_BINARY_CHUNK_BYTES), stat.size - offset);
        const handle = await fs.promises.open(absoluteBase, 'r');
        let content: Buffer;
        try {
          content = Buffer.alloc(length);
          const { bytesRead } = await handle.read(content, 0, length, offset);
          content = content.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }
        if (offset === 0 && !validBinaryPreview(content, mimeType)) {
          return { ok: false, type, error: 'file-list: file content does not match its preview type' };
        }
        return {
          ok: true,
          type,
          result: {
            root: { id: root.id, label: root.label },
            path: relativeBase,
            dataBase64: content.toString('base64'),
            mimeType,
            size: stat.size,
            offset,
            contentLength: content.length,
            eof: offset + content.length >= stat.size,
            truncated: offset + content.length < stat.size,
          },
        };
      }
      const limit = Math.min(MAX_READ_LIMIT, Math.max(1, Math.trunc(Number(payload.limit)) || DEFAULT_READ_LIMIT));
      const handle = await fs.promises.open(absoluteBase, 'r');
      try {
        const length = Math.min(stat.size, limit);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        const content = buffer.subarray(0, bytesRead);
        if (content.includes(0)) return { ok: false, type, error: 'file-list: binary files cannot be previewed' };
        return {
          ok: true,
          type,
          result: {
            root: { id: root.id, label: root.label },
            path: relativeBase,
            content: content.toString('utf8'),
            size: stat.size,
            truncated: stat.size > bytesRead,
          },
        };
      } finally {
        await handle.close();
      }
    }
    if (operation !== 'list') return { ok: false, type, error: `file-list: unsupported operation: ${operation}` };
    const baseStat = await fs.promises.stat(absoluteBase);
    if (!baseStat.isDirectory()) return { ok: false, type, error: 'file-list: path is not a directory' };

    const recursive = payload.recursive === true;
    const directoryVersion = recursive ? undefined : readDirectoryVersion(absoluteBase);
    const query = String(payload.query ?? '').trim();
    const includeHidden = payload.includeHidden === true;
    const rawKinds = Array.isArray(payload.kinds) ? payload.kinds.map(String) : ['file', 'directory', 'symlink'];
    const kinds = new Set<EntryKind>(rawKinds.filter((value): value is EntryKind => value === 'file' || value === 'directory' || value === 'symlink'));
    if (kinds.size === 0) return { ok: false, type, error: 'file-list: kinds must include file, directory, or symlink' };
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(payload.limit)) || DEFAULT_LIMIT));
    const exhaustive = search?.exhaustive === true;
    const maxDepth = exhaustive ? Number.POSITIVE_INFINITY : Math.min(MAX_SEARCH_DEPTH, Math.max(0, Math.trunc(Number(payload.maxDepth)) || DEFAULT_SEARCH_DEPTH));
    let offset = decodeCursor(payload.cursor);

    const exclude = Array.isArray(payload.exclude) ? payload.exclude.map(String).filter(Boolean).slice(0, 50) : [];
    const cacheKey = JSON.stringify([rootReal, absoluteBase, relativeBase, recursive, includeHidden, [...kinds], maxDepth, exhaustive, exclude, payload.cacheVersion]);
    const resultKey = JSON.stringify([cacheKey, query, payload.fuzzy !== false, payload.matchPath === true]);
    let snapshotId = randomUUID();
    let savedPage: { key: string; candidates: Candidate[]; scanTruncated: boolean } | undefined;
    if (search && payload.cursor) {
      const cursor = JSON.parse(Buffer.from(String(payload.cursor), 'base64url').toString('utf8')) as { id: string; offset: number };
      if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0) throw new Error('文件检索分页参数无效');
      savedPage = searchPages.get(cursor.id);
      if (!savedPage || savedPage.key !== resultKey) throw new Error('搜索结果已过期，请重新搜索');
      snapshotId = cursor.id as typeof snapshotId;
      offset = cursor.offset;
    }
    const cached = search ? searchCache.get(cacheKey) : undefined;
    const snapshot = savedPage ?? cached ?? await collectCandidates({
      absoluteBase,
      rootRelativeBase: relativeBase,
      recursive,
      query: search ? '' : query,
      includeHidden,
      kinds,
      maxDepth,
      exclude,
      signal: search?.signal,
      exhaustive,
    });
    search?.signal.throwIfAborted();
    if (search && !cached && !savedPage) searchCache.set(cacheKey, snapshot);
    const { scanTruncated } = snapshot;
    const candidates = savedPage ? savedPage.candidates : search ? snapshot.candidates.flatMap((candidate) => {
      const value = payload.matchPath === true ? candidate.requestRelativePath : path.posix.basename(candidate.requestRelativePath);
      const score = fuzzyScore(value, query, payload.fuzzy !== false);
      return score == null ? [] : [{ ...candidate, score }];
    }) : [...snapshot.candidates];
    if (!savedPage) candidates.sort((left, right) => {
      if (query && left.score !== right.score) return left.score - right.score;
      if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : right.kind === 'directory' ? 1 : 0;
      return left.requestRelativePath.localeCompare(right.requestRelativePath);
    });
    if (search && (!savedPage || exhaustive)) searchPages.set(snapshotId, { key: resultKey, candidates, scanTruncated });
    const page = candidates.slice(offset, offset + limit);
    const entries = await Promise.all(page.map((candidate) => describeEntry(
      candidate.absolutePath,
      candidate.rootRelativePath,
      candidate.requestRelativePath,
      candidate.kind,
      rootReal,
    )));
    const nextOffset = offset + page.length;
    const hasMore = nextOffset < candidates.length;
    return {
      ok: true,
      type,
      result: {
        root: { id: root.id, label: root.label },
        path: relativeBase,
        entries,
        directoryVersion,
        directoryChanged: directoryVersion !== undefined && directoryVersion !== readDirectoryVersion(absoluteBase),
        nextCursor: hasMore ? search ? Buffer.from(JSON.stringify({ id: snapshotId, offset: nextOffset })).toString('base64url') : encodeCursor(nextOffset) : undefined,
        truncated: scanTruncated || hasMore,
        scanTruncated,
        total: candidates.length,
      },
    };
  } catch (err) {
    return { ok: false, type, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Async, generic file search that also returns the ancestor entries needed to render result paths. */
export function fileSearch(payload: Record<string, unknown>, actionId?: string): ActionResult {
  const type = 'file-search';
  const scope = JSON.stringify([payload.rootId ?? 'weacon-home', payload.path ?? '']);
  if (typeof payload.cancelActionId === 'string') {
    return { ok: true, type, result: { cancelled: cancelSearch(payload.cancelActionId, scope) } };
  }
  const query = String(payload.query ?? '').trim();
  if (!query) return { ok: false, type, error: 'file-search: missing payload.query' };
  const weaconUrl = process.env.WEACON_URL;
  if (!weaconUrl) return { ok: false, type, error: 'file-search: missing WEACON_URL' };
  const searchId = actionId ?? randomUUID();
  const controller = startSearch(searchId, scope);

  void (async () => {
    try {
      await sendCallback(weaconUrl, { actionId, actionType: type, stage: 'started', payload: { query } });
      controller.signal.throwIfAborted();
      const response = await fileList({
        ...payload,
        operation: 'list',
        recursive: true,
        query,
        limit: Math.min(500, Math.max(1, Math.trunc(Number(payload.limit)) || 200)),
      }, { signal: controller.signal, exhaustive: payload.exhaustive === true });
      if (!response.ok) throw new Error(response.error ?? 'file-search failed');
      controller.signal.throwIfAborted();
      const result = response.result as {
        root: { id: string; label: string };
        path: string;
        entries: FileEntry[];
        nextCursor?: string;
        truncated: boolean;
        scanTruncated: boolean;
        total: number;
      };
      const byPath = new Map<string, FileEntry & { match: boolean }>();
      for (const entry of result.entries) {
        const parts = entry.relativePath.split('/').filter(Boolean);
        for (let index = 1; index < parts.length; index += 1) {
          const relativePath = parts.slice(0, index).join('/');
          const fullPath = result.path ? `${result.path}/${relativePath}` : relativePath;
          if (!byPath.has(fullPath)) {
            byPath.set(fullPath, {
              id: `directory:${fullPath}`,
              name: parts[index - 1],
              path: fullPath,
              relativePath,
              type: 'directory',
              match: false,
            });
          }
        }
        byPath.set(entry.path, { ...entry, match: true });
      }
      await sendCallback(weaconUrl, {
        actionId,
        actionType: type,
        stage: 'done',
        payload: {
          root: result.root,
          path: result.path,
          entries: [...byPath.values()],
          matched: result.entries.length,
          nextCursor: result.nextCursor,
          truncated: result.truncated,
          scanTruncated: result.scanTruncated,
          total: result.total,
          searchVersion: 2,
          exhaustive: payload.exhaustive === true,
        },
      });
    } catch (error) {
      await sendCallback(weaconUrl, {
        actionId,
        actionType: type,
        stage: 'failed',
        payload: { error: controller.signal.aborted ? '文件检索已取消' : error instanceof Error ? error.message : String(error), cancelled: controller.signal.aborted },
      });
    } finally {
      finishSearch(searchId);
    }
  })();

  return { ok: true, type, result: { started: true, query } };
}
