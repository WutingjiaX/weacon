import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureResourcesRoot, tasksRoot } from '../identity.js';
import type { ActionResult } from './index.js';

const ACTION_TYPE = 'chat-resource';
const MAX_RESOURCE_BYTES = 10 * 1024 * 1024;
const MAX_CHUNK_BYTES = 1024 * 1024;
const SAFE_ID = /^[A-Za-z0-9_-]{8,80}$/;

export interface ChatResourceDescriptor {
  resourceId: string;
  chatId: string;
  kind: 'image' | 'file';
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  width?: number;
  height?: number;
  status: 'uploading' | 'ready';
}

interface StoredResource extends ChatResourceDescriptor {
  extension?: string;
}

function fail(message: string): ActionResult {
  return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: ${message}` };
}

function requiredId(value: unknown, name: 'chatId' | 'resourceId' | 'taskId'): string {
  const id = String(value ?? '').trim();
  if (!SAFE_ID.test(id)) throw new Error(`invalid ${name}`);
  return id;
}

function chatDir(chatId: string): string {
  const dir = path.join(ensureResourcesRoot(), chatId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function metadataPath(chatId: string, resourceId: string): string {
  return path.join(chatDir(chatId), `${resourceId}.meta.json`);
}

function legacyMetadataPath(chatId: string, resourceId: string): string {
  return path.join(chatDir(chatId), `${resourceId}.json`);
}

function partPath(chatId: string, resourceId: string): string {
  return path.join(chatDir(chatId), `${resourceId}.part`);
}

function readMetadata(chatId: string, resourceId: string): StoredResource {
  for (const target of [metadataPath(chatId, resourceId), legacyMetadataPath(chatId, resourceId)]) {
    try {
      const value = JSON.parse(fs.readFileSync(target, 'utf8')) as StoredResource;
      if (value.resourceId === resourceId && value.chatId === chatId && (value.status === 'uploading' || value.status === 'ready')) return value;
    } catch {
      // Try the legacy sidecar path before reporting a missing resource.
    }
  }
  throw new Error('resource not found');
}

function metadataExists(chatId: string, resourceId: string): boolean {
  return fs.existsSync(metadataPath(chatId, resourceId)) || fs.existsSync(legacyMetadataPath(chatId, resourceId));
}

function writeMetadata(value: StoredResource): void {
  const target = metadataPath(value.chatId, value.resourceId);
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, target);
}

function readyPath(meta: StoredResource): string {
  if (!meta.extension) throw new Error('resource not ready');
  return path.join(chatDir(meta.chatId), `${meta.resourceId}.${meta.extension}`);
}

function localOutputPath(value: unknown, taskIdValue: unknown, relativeCwdValue: unknown): string {
	const requested = String(value ?? '').trim();
	let candidate = requested;
	let allowedRoot: string | undefined;
	if (!path.isAbsolute(requested)) {
		const taskId = requiredId(taskIdValue, 'taskId');
		const worktree = fs.realpathSync(path.join(tasksRoot(), taskId, 'worktree'));
		const relativeCwd = String(relativeCwdValue ?? '.').trim() || '.';
		candidate = path.resolve(worktree, relativeCwd, requested);
		allowedRoot = worktree;
	}
	const resolved = fs.realpathSync(candidate);
	if (allowedRoot && resolved !== allowedRoot && !resolved.startsWith(`${allowedRoot}${path.sep}`)) {
		throw new Error('relative local output escapes the task worktree');
	}
	if (!fs.lstatSync(resolved).isFile()) throw new Error('local output is not a regular file');
	return resolved;
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sniffImage(file: string): { mimeType: string; extension: string; width?: number; height?: number } {
  const data = fs.readFileSync(file);
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mimeType: 'image/png', extension: 'png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length >= 10 && (data.subarray(0, 6).toString('ascii') === 'GIF87a' || data.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return { mimeType: 'image/gif', extension: 'gif', width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    const kind = data.subarray(12, 16).toString('ascii');
    if (kind === 'VP8X' && data.length >= 30) {
      const width = data[24] | (data[25] << 8) | (data[26] << 16);
      const height = data[27] | (data[28] << 8) | (data[29] << 16);
      return { mimeType: 'image/webp', extension: 'webp', width: width + 1, height: height + 1 };
    }
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) { offset += 1; continue; }
      const marker = data[offset + 1];
      if (marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
      const length = data.readUInt16BE(offset + 2);
      if (length < 2 || offset + 2 + length > data.length) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return { mimeType: 'image/jpeg', extension: 'jpg', width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  throw new Error('invalid or unsupported image');
}

function safeFileExtension(fileName: string): string {
  const extension = path.extname(fileName).slice(1).toLowerCase();
  return /^[a-z0-9][a-z0-9._+-]{0,15}$/.test(extension) ? extension : 'bin';
}

function descriptor(meta: StoredResource): ChatResourceDescriptor {
  const { extension: _extension, ...publicMeta } = meta;
  return publicMeta;
}

export interface ResolvedChatResource {
  descriptor: ChatResourceDescriptor;
  absolutePath: string;
}

export function resolveReadyChatResource(chatIdValue: unknown, resourceIdValue: unknown): ResolvedChatResource {
  const chatId = requiredId(chatIdValue, 'chatId');
  const resourceId = requiredId(resourceIdValue, 'resourceId');
  const meta = readMetadata(chatId, resourceId);
  if (meta.status !== 'ready') throw new Error('resource not ready');
  const absolutePath = readyPath(meta);
  if (!fs.lstatSync(absolutePath).isFile()) throw new Error('resource file not found');
  return { descriptor: descriptor(meta), absolutePath };
}

export function resolveChatResources(chatId: string, value: unknown): ResolvedChatResource[] {
  if (!Array.isArray(value)) return [];
  if (value.length > 4) throw new Error('at most 4 resources are allowed per turn');
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('invalid resource reference');
    return resolveReadyChatResource(chatId, (item as Record<string, unknown>).resourceId);
  });
}

export function chatResource(payload: Record<string, unknown>): ActionResult {
  try {
		const operation = String(payload.operation ?? '').trim();
		const chatId = requiredId(payload.chatId, 'chatId');
		const resourceId = requiredId(payload.resourceId, 'resourceId');

		if (operation === 'import-local') {
			const source = localOutputPath(payload.imagePath ?? payload.absolutePath, payload.taskId, payload.relativeCwd);
			const stat = fs.statSync(source);
			if (stat.size <= 0 || stat.size > MAX_RESOURCE_BYTES) return fail('local output must be between 1 byte and 10 MB');
			if (metadataExists(chatId, resourceId)) return { ok: true, type: ACTION_TYPE, result: descriptor(readMetadata(chatId, resourceId)) };
			const image = sniffImage(source);
			const meta: StoredResource = {
				resourceId, chatId, kind: 'image', fileName: path.basename(source), mimeType: image.mimeType,
				byteSize: stat.size, sha256: sha256File(source), width: image.width, height: image.height,
				extension: image.extension, status: 'ready',
			};
			const target = readyPath(meta);
			try {
				fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
				writeMetadata(meta);
			} catch (error) {
				fs.rmSync(target, { force: true });
				throw error;
			}
			return { ok: true, type: ACTION_TYPE, result: descriptor(meta) };
		}

    if (operation === 'upload-init') {
      const byteSize = Number(payload.byteSize);
      const sha256 = String(payload.sha256 ?? '').toLowerCase();
      const mimeType = String(payload.mimeType ?? '').toLowerCase();
      const fileName = path.basename(String(payload.fileName ?? 'attachment'));
      if (!Number.isSafeInteger(byteSize) || byteSize <= 0 || byteSize > MAX_RESOURCE_BYTES) return fail('invalid byteSize');
      if (!/^[a-f0-9]{64}$/.test(sha256)) return fail('invalid sha256');
      const meta: StoredResource = { resourceId, chatId, kind: 'file', fileName, mimeType: mimeType || 'application/octet-stream', byteSize, sha256, status: 'uploading' };
      const part = partPath(chatId, resourceId);
      if (metadataExists(chatId, resourceId)) {
        const existing = readMetadata(chatId, resourceId);
        if (existing.sha256 !== sha256 || existing.byteSize !== byteSize) return fail('resource id conflict');
        const nextOffset = existing.status === 'ready' ? existing.byteSize : (fs.existsSync(part) ? fs.statSync(part).size : 0);
        return { ok: true, type: ACTION_TYPE, result: { resourceId, nextOffset, status: existing.status } };
      }
      fs.writeFileSync(part, Buffer.alloc(0), { mode: 0o600, flag: 'wx' });
      writeMetadata(meta);
      return { ok: true, type: ACTION_TYPE, result: { resourceId, nextOffset: 0, status: 'uploading' } };
    }

    if (operation === 'upload-chunk') {
      const meta = readMetadata(chatId, resourceId);
      if (meta.status !== 'uploading') return fail('resource not uploading');
      const offset = Number(payload.offset);
      if (!Number.isSafeInteger(offset) || offset < 0) return fail('invalid offset');
      const data = Buffer.from(String(payload.dataBase64 ?? ''), 'base64');
      if (!data.length || data.length > MAX_CHUNK_BYTES) return fail('invalid chunk size');
      const file = partPath(chatId, resourceId);
      const partStat = fs.lstatSync(file);
      if (!partStat.isFile()) return fail('invalid partial resource');
      const current = partStat.size;
      if (offset > current || offset + data.length > meta.byteSize) return fail(`offset conflict (expected ${current})`);
      if (offset < current) {
        if (offset + data.length > current) return fail(`offset conflict (expected ${current})`);
        const existing = Buffer.allocUnsafe(data.length);
        const fd = fs.openSync(file, 'r');
        try { fs.readSync(fd, existing, 0, data.length, offset); } finally { fs.closeSync(fd); }
        if (!existing.equals(data)) return fail(`offset conflict (expected ${current})`);
        return { ok: true, type: ACTION_TYPE, result: { resourceId, receivedBytes: data.length, nextOffset: current } };
      }
      fs.appendFileSync(file, data);
      return { ok: true, type: ACTION_TYPE, result: { resourceId, receivedBytes: data.length, nextOffset: current + data.length } };
    }

    if (operation === 'upload-complete') {
      const meta = readMetadata(chatId, resourceId);
      if (meta.status === 'ready') return { ok: true, type: ACTION_TYPE, result: descriptor(meta) };
      const part = partPath(chatId, resourceId);
      const partStat = fs.lstatSync(part);
      if (!partStat.isFile()) return fail('invalid partial resource');
      if (partStat.size !== meta.byteSize) return fail('size mismatch');
      if (sha256File(part) !== meta.sha256) return fail('hash mismatch');
      let detected: Pick<StoredResource, 'kind' | 'mimeType' | 'extension' | 'width' | 'height'>;
      try {
        const image = sniffImage(part);
        if (meta.mimeType.startsWith('image/') && image.mimeType !== meta.mimeType) return fail('media type mismatch');
        detected = { kind: 'image', ...image };
      } catch (err) {
        if (meta.mimeType.startsWith('image/')) return fail(err instanceof Error ? err.message : String(err));
        detected = { kind: 'file', mimeType: meta.mimeType, extension: safeFileExtension(meta.fileName) };
      }
      const complete: StoredResource = { ...meta, ...detected, status: 'ready' };
      fs.renameSync(part, readyPath(complete));
      writeMetadata(complete);
      return { ok: true, type: ACTION_TYPE, result: descriptor(complete) };
    }

    if (operation === 'stat') {
      return { ok: true, type: ACTION_TYPE, result: descriptor(readMetadata(chatId, resourceId)) };
    }

    if (operation === 'read') {
      const { descriptor: meta, absolutePath } = resolveReadyChatResource(chatId, resourceId);
      const offset = Math.max(0, Math.trunc(Number(payload.offset ?? 0)) || 0);
      const requested = Math.trunc(Number(payload.length ?? MAX_CHUNK_BYTES)) || MAX_CHUNK_BYTES;
      const length = Math.min(MAX_CHUNK_BYTES, Math.max(1, requested), meta.byteSize - offset);
      if (offset >= meta.byteSize || length <= 0) return fail('read out of range');
      const data = Buffer.allocUnsafe(length);
      const fd = fs.openSync(absolutePath, 'r');
      try { fs.readSync(fd, data, 0, length, offset); } finally { fs.closeSync(fd); }
      return { ok: true, type: ACTION_TYPE, result: { resourceId, mimeType: meta.mimeType, byteSize: meta.byteSize, offset, contentLength: length, eof: offset + length >= meta.byteSize, dataBase64: data.toString('base64') } };
    }

    if (operation === 'delete') {
      let meta: StoredResource;
      try { meta = readMetadata(chatId, resourceId); } catch { return { ok: true, type: ACTION_TYPE, result: { resourceId, deleted: false } }; }
      fs.rmSync(partPath(chatId, resourceId), { force: true });
      if (meta.extension) fs.rmSync(readyPath(meta), { force: true });
      fs.rmSync(metadataPath(chatId, resourceId), { force: true });
      // Old resources used this path for metadata. Never remove it for a
      // current JSON attachment because that path is the attachment itself.
      if (meta.extension !== 'json') fs.rmSync(legacyMetadataPath(chatId, resourceId), { force: true });
      return { ok: true, type: ACTION_TYPE, result: { resourceId, deleted: true } };
    }

    return fail(`unsupported operation: ${operation || '(empty)'}`);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
