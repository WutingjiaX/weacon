/** Exact host paths only: ordinary keywords must not scan entire machines. */
export function isFileSearchPath(value: string): boolean {
  return value.length > 1 && value.length <= 4096 && (value.startsWith('/') || value.startsWith('~/'))
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export function searchQueryError(value: string): string | undefined {
  if (/[\u0000-\u001f\u007f]/.test(value)) return '请输入单行关键词或文件路径，不能包含控制字符。';
  if (value.length > 4096) return '文件路径最多 4096 字。';
  if (value.length > 200 && !isFileSearchPath(value)) return '普通关键词最多 200 字；完整文件路径最多 4096 字。';
}

export function fileResourceUrl(file: { agentId: string; path: string }, operation: 'read-absolute' | 'preview-absolute' | 'download-absolute' = 'read-absolute'): string {
  return `/api/agents/${encodeURIComponent(file.agentId)}/files?${new URLSearchParams({ absolutePath: file.path, operation })}`;
}

export function fileResourceSize(size: number): string {
  if (size < 1024) return `${size.toLocaleString()} B`;
  const unit = size < 1024 * 1024 ? 'KB' : 'MB';
  return `${Number((size / (unit === 'KB' ? 1024 : 1024 * 1024)).toFixed(1))} ${unit}`;
}

export function fileResourceType(path: string): string {
  const name = path.split('/').at(-1) ?? '';
  return name.lastIndexOf('.') > 0 && !name.endsWith('.') ? name.split('.').at(-1)!.toUpperCase() : '文本';
}

/** Keep the useful directory suffix visible; the full path remains available via title/copy. */
export function fileResourceDirectory(path: string): string {
  const parts = path.split('/').filter(Boolean).slice(0, -1);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : path.slice(0, path.lastIndexOf('/') + 1) || '/';
}

export function fileMachineType(deviceType?: 'devbox' | 'local'): string | undefined {
  return deviceType === 'local' ? '本地机器' : deviceType === 'devbox' ? 'DevBox' : undefined;
}
