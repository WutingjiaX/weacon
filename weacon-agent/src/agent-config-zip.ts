import { MAX_AGENT_ZIP_BYTES, MAX_AGENT_ZIP_ENTRIES, MAX_AGENT_FILE_BYTES, MAX_AGENT_BUNDLE_BYTES, MAX_AGENT_BUNDLE_FILES } from './agent-config-limits.js';
import { inflateRawSync } from 'node:zlib';
import { agentZipRoot } from './agent-assets.js';
import { AgentConfigError } from './agent-config-client.js';

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function invalid(): never { throw new AgentConfigError('ZIP 无效、包含不支持的条目或超过限制'); }

/** Bounded central-directory reader. Never extracts paths onto the filesystem. */
export interface AgentZipEntries extends Map<string, Buffer> { syncManifest?: unknown }
export function decodeAgentZip(data: Buffer): AgentZipEntries {
  try { return readAgentZip(data); }
  catch (error) { if (error instanceof AgentConfigError) throw error; invalid(); }
}
function readAgentZip(data: Buffer): AgentZipEntries {
  if (data.length > MAX_AGENT_ZIP_BYTES || data.length < 22) invalid();
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50 && i + 22 + data.readUInt16LE(i + 20) === data.length) { end = i; break; }
  }
  if (end < 0 || data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6)) invalid();
  const count = data.readUInt16LE(end + 10), size = data.readUInt32LE(end + 12), start = data.readUInt32LE(end + 16);
  if (count > MAX_AGENT_ZIP_ENTRIES || count !== data.readUInt16LE(end + 8) || start + size !== end) invalid();
  let offset = start, total = 0;
  const entries = new Map<string, Buffer>() as AgentZipEntries; const names = new Set<string>();
  const files: { name: string; method: number; checksum: number; compressed: number; bytes: number; body: number }[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) invalid();
    const flags = data.readUInt16LE(offset + 8), method = data.readUInt16LE(offset + 10);
    const checksum = data.readUInt32LE(offset + 16), compressed = data.readUInt32LE(offset + 20), bytes = data.readUInt32LE(offset + 24);
    const nameSize = data.readUInt16LE(offset + 28), extraSize = data.readUInt16LE(offset + 30), commentSize = data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42), mode = data.readUInt32LE(offset + 38) >>> 16;
    if ((flags & 1) || ![0, 8].includes(method) || (mode & 0xf000) === 0xa000
      || offset + 46 + nameSize + extraSize + commentSize > end || local + 30 > start) invalid();
    const name = decoder.decode(data.subarray(offset + 46, offset + 46 + nameSize));
    if (!name || name.length > 1024 || /[\\\0]/.test(name) || name.startsWith('/') || name.split('/').some((p, j, a) => p === '.' || p === '..' || (!p && j !== a.length - 1)) || names.has(name)) invalid();
    names.add(name); offset += 46 + nameSize + extraSize + commentSize;
    if (data.readUInt32LE(local) !== 0x04034b50 || data.readUInt16LE(local + 8) !== method || data.readUInt16LE(local + 6) !== flags) invalid();
    const localNameSize = data.readUInt16LE(local + 26), localExtraSize = data.readUInt16LE(local + 28);
    const body = local + 30 + localNameSize + localExtraSize;
    if (body + compressed > start || decoder.decode(data.subarray(local + 30, local + 30 + localNameSize)) !== name) invalid();
    if (name.endsWith('/')) { if (bytes) invalid(); continue; }
    files.push({ name, method, checksum, compressed, bytes, body });
  }
  if (offset !== end) invalid();
  const prefix = agentZipRoot(files.map((file) => file.name));
  for (const file of files) {
    if (!file.name.startsWith(prefix)) continue;
    const { method, checksum, compressed, bytes, body } = file, name = file.name.slice(prefix.length);
    if (bytes > MAX_AGENT_FILE_BYTES) invalid();
    total += bytes; if (total > MAX_AGENT_BUNDLE_BYTES || entries.size >= MAX_AGENT_BUNDLE_FILES) invalid();
    const compressedData = data.subarray(body, body + compressed);
    const content = method === 0 ? compressedData : inflateRawSync(compressedData, { maxOutputLength: Math.max(1, bytes) });
    if (content.length !== bytes || crc32(content) !== checksum) invalid();
    entries.set(name, content);
  }
  const comment = data.subarray(end + 22).toString('utf8');
  try { entries.syncManifest = (JSON.parse(comment) as { weaconAgentSync?: unknown }).weaconAgentSync; } catch { /* Optional ZIP comment. */ }
  return entries;
}
/** Stored ZIP entries are interoperable without an external archive dependency. */
export function encodeAgentZip(entries: Map<string, string> | Map<string, Buffer>, syncManifest?: unknown): Buffer {
  const locals: Buffer[] = [], directories: Buffer[] = []; let offset = 0;
  for (const [name, text] of entries) {
    const filename = Buffer.from(name), body = Buffer.from(text), checksum = crc32(body);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6); local.writeUInt32LE(checksum, 14); local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22); local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8); central.writeUInt32LE(checksum, 16); central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, filename, body); directories.push(central, filename); offset += local.length + filename.length + body.length;
  }
  const central = Buffer.concat(directories), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.size, 8); end.writeUInt16LE(entries.size, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  const comment = syncManifest ? Buffer.from(JSON.stringify({ weaconAgentSync: syncManifest })) : Buffer.alloc(0);
  if (comment.length > 65535) invalid();
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, central, end, comment]);
}
