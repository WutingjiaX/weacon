import fs from 'node:fs';
import path from 'node:path';

export function readPiSessionHeader(file: string): Record<string, unknown> {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(16_384); const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const header: unknown = JSON.parse(buffer.subarray(0, count).toString('utf8').split('\n', 1)[0]);
    if (!header || typeof header !== 'object' || Array.isArray(header) || !('type' in header) || header.type !== 'session') {
      throw new Error('invalid native Pi session header');
    }
    return header as Record<string, unknown>;
  } finally { fs.closeSync(fd); }
}

/** Pi file names contain timestamps; identity comes from the bounded native header. */
export function locatePiSessionFile(sessionId: string, home: string): string | null {
  const pending = [path.join(home, 'sessions')];
  while (pending.length) {
    const dir = pending.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          if (readPiSessionHeader(file).id === sessionId) return file;
        } catch { /* incomplete headers are retried */ }
      }
    }
  }
  return null;
}
