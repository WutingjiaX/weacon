import JSZip from 'jszip';
import { agentZipRoot, assetFromBytes, safeAssetPath, validateAssetBundle } from './agentAssets.ts';

const MAX_ZIP_BYTES = 100 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
async function readEntry(entry) {
  return new Promise((resolve, reject) => {
    const stream = entry.internalStream('uint8array');
    let bytes = 0, settled = false;
    const chunks = [];
    const fail = (error) => { if (!settled) { settled = true; stream.pause(); reject(error); } };
    stream.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.byteLength;
      if (bytes > MAX_FILE_BYTES) { fail(new Error(`文件不能超过 10 MiB：${entry.name}`)); return; }
      chunks.push(chunk);
    });
    stream.on('error', fail);
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      const result = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
      resolve(result);
    });
    stream.resume();
  });
}
export async function parseAgentZip(file) {
  if (!file.name.toLowerCase().endsWith('.zip')) throw new Error('请选择 ZIP 文件');
  if (file.size > MAX_ZIP_BYTES) throw new Error('ZIP 文件不能超过 100 MiB');
  const archive = await JSZip.loadAsync(await file.arrayBuffer());
  const all = Object.values(archive.files);
  if (all.length > 20480) throw new Error('ZIP 条目过多');
  for (const entry of all) {
    const original = entry.unsafeOriginalName ?? entry.name;
    safeAssetPath(original.replace(/\/$/, ''));
    if (typeof entry.unixPermissions === 'number' && (entry.unixPermissions & 0xf000) === 0xa000) throw new Error(`不允许符号链接：${entry.name}`);
  }
  const entries = all.filter((entry) => !entry.dir);
  const prefix = agentZipRoot(entries.map((entry) => entry.name));
  const assets = entries.filter((entry) => entry.name.startsWith(prefix));
  if (assets.length > 2001) throw new Error('最多包含 2000 个资产文件及 AGENTS.md');
  const root = assets.find((entry) => entry.name === `${prefix}AGENTS.md`);
  const agentsMd = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readEntry(root));
  const files = []; let total = 0;
  for (const entry of assets) {
    if (entry === root) continue;
    const bytes = await readEntry(entry);
    total += bytes.length;
    if (total > 50 * 1024 * 1024) throw new Error('资产总内容不能超过 50 MiB');
    files.push(assetFromBytes(entry.name.slice(prefix.length), bytes));
  }
  return validateAssetBundle(agentsMd, files);
}
