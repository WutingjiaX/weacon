/** Byte-preserving Agent assets shared by the browser, storage and runtime. */
export interface AgentAssetFile { path: string; content: string; encoding?: 'base64' }
export interface AgentAssetBundle { agentsMd: string; skills: AgentAssetFile[]; files?: AgentAssetFile[] }
const encoder = new TextEncoder();
export function safeAssetPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 1024 || value.trim() !== value
    || value.startsWith('/') || /[\\\0]/.test(value)
    || value.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error(`文件路径无效：${String(value)}`);
  return value;
}
export function assetBytes(file: Pick<AgentAssetFile, 'content' | 'encoding'>): Uint8Array {
  if (typeof file.content !== 'string') throw new Error('文件内容必须是字符串');
  if (file.encoding === undefined) return encoder.encode(file.content);
  if (file.encoding !== 'base64' || file.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content)) throw new Error('文件 base64 编码无效');
  const raw = atob(file.content);
  if (btoa(raw) !== file.content) throw new Error('文件 base64 编码无效');
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
}
export function assetFromBytes(path: string, bytes: Uint8Array): AgentAssetFile {
  safeAssetPath(path);
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    // NUL-containing resources stay binary even when technically valid UTF-8.
    if (!content.includes('\0')) return { path, content };
  } catch { /* Binary data is encoded without changing its bytes. */ }
  let raw = '';
  for (let start = 0; start < bytes.length; start += 8192) raw += String.fromCharCode(...bytes.subarray(start, start + 8192));
  return { path, content: btoa(raw), encoding: 'base64' };
}
export function agentAssetFiles(bundle: Pick<AgentAssetBundle, 'skills' | 'files'>): AgentAssetFile[] {
  return bundle.files ?? bundle.skills.map((file) => {
    if (!file || typeof file.path !== 'string') throw new Error('文件路径无效');
    safeAssetPath(file.path);
    return { ...file, path: `skills/${file.path}` };
  });
}
export function legacySkillFiles(files: AgentAssetFile[]): AgentAssetFile[] {
  return files.filter((file) => file.path.startsWith('skills/') && !file.encoding)
    .map((file) => ({ path: file.path.slice(7), content: file.content }));
}
export function hasExtendedAssets(files: AgentAssetFile[]): boolean {
  return files.some((file) => !file.path.startsWith('skills/') || file.encoding !== undefined);
}
export function validateAssetBundle(agentsMd: unknown, files: unknown): { agentsMd: string; files: AgentAssetFile[]; skills: AgentAssetFile[] } {
  if (typeof agentsMd !== 'string') throw new Error('AGENTS.md 内容必须是字符串（根目录入口，UTF-8 文本）');
  if (encoder.encode(agentsMd).length > 10 * 1024 * 1024) throw new Error('AGENTS.md 不能超过 10 MiB');
  if (!Array.isArray(files) || files.length > 2000) throw new Error('文件数组最多包含 2000 个资产文件');
  const paths = new Set<string>(['AGENTS.md']);
  let total = 0;
  const normalized = files.map((file: AgentAssetFile) => {
    if (!file || typeof file !== 'object') throw new Error('文件格式无效');
    const path = safeAssetPath(file.path);
    if (paths.has(path)) throw new Error(`文件路径重复：${path}`);
    paths.add(path);
    if (typeof file.content === 'string' && file.content.length > (file.encoding ? 4 * Math.ceil(10 * 1024 * 1024 / 3) : 10 * 1024 * 1024)) throw new Error(`文件不能超过 10 MiB：${path}`);
    const bytes = assetBytes(file).length;
    if (bytes > 10 * 1024 * 1024) throw new Error(`文件不能超过 10 MiB：${path}`);
    total += bytes;
    return { path, content: file.content, ...(file.encoding ? { encoding: file.encoding } : {}) };
  });
  for (const path of paths) {
    const segments = path.split('/');
    for (let index = 1; index < segments.length; index++) if (paths.has(segments.slice(0, index).join('/'))) throw new Error(`文件/目录冲突：${path}`);
  }
  if (total > 50 * 1024 * 1024) throw new Error('资产总内容不能超过 50 MiB');
  normalized.sort((left, right) => left.path.localeCompare(right.path));
  return { agentsMd, files: normalized, skills: legacySkillFiles(normalized) };
}
/** Prefer a true root entry; otherwise accept exactly one shallowest enclosing directory. */
export function agentZipRoot(paths: string[]): string {
  const candidates = paths.filter((name) => name === 'AGENTS.md' || name.endsWith('/AGENTS.md'));
  if (!candidates.length) throw new Error('ZIP 中缺少 AGENTS.md');
  const depth = Math.min(...candidates.map((name) => name.split('/').length));
  const roots = candidates.filter((name) => name.split('/').length === depth);
  if (roots.length !== 1) throw new Error('ZIP 中包含多个入口 AGENTS.md，无法确定 Agent 根目录');
  return roots[0].slice(0, -'AGENTS.md'.length);
}
