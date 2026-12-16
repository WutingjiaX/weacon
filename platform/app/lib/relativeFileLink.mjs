/** Recognize file references without taking over web URLs or page anchors. */
export function relativeFileLink(href) {
  if (!href || /^[\/#?]/.test(href) || /^[a-z][a-z\d+.-]*:/i.test(href)) return null;
  let decoded;
  try { decoded = decodeURIComponent(href); } catch { return null; }
  if (/^[\/#?]/.test(decoded) || /[\\\0]/.test(decoded)) return null;
  const match = decoded.match(/^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?)?$/);
  const path = match?.[1];
  if (!path || /[?#:]/.test(path)) return null;
  const name = path.split('/').at(-1);
  if (!name || name === '.' || name === '..') return null;
  if (!path.startsWith('./') && !path.startsWith('../') && !/\.[^./]+$/.test(name) && !/^(?:Dockerfile|Makefile|LICENSE|AGENTS|README)$/.test(name)) return null;
  const line = Number(match[2] || match[3]) || undefined;
  if (line !== undefined && !Number.isSafeInteger(line)) return null;
  return { path, line };
}

/** Normalize within the task worktree, refusing traversal above its root. */
export function resolveRelativeFile(cwd, filePath) {
  const parts = [];
  for (const segment of `${cwd}/${filePath}`.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      if (/[\\\0]/.test(segment)) return null;
      parts.push(segment);
    }
  }
  return parts.length ? parts.join('/') : null;
}
