import fs from 'node:fs';

export const STREAM_SESSION_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
type Row = Record<string, unknown>;

// Control flow only: callers must not turn this into a missing-child fallback.
export class HistoryWorkerRequired extends Error {}

function parseRow(line: string): Row | null {
  if (!line.trim()) return null;
  try {
    const row: unknown = JSON.parse(line);
    return row && typeof row === 'object' ? row as Row : null;
  } catch {
    // Preserve the existing handling of malformed or concurrently appended tails.
    return null;
  }
}

class JsonLineSnapshot {
  readonly fd: number;
  readonly size: number;
  private buffered?: Row[];

  constructor(file: string) {
    this.fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(this.fd);
      if (!stat.isFile()) throw new Error('session path is not a file');
      this.size = stat.size;
    } catch (error) {
      fs.closeSync(this.fd);
      throw error;
    }
  }

  *rows(): Generator<Row> {
    if (this.size <= STREAM_SESSION_BYTES) {
      if (!this.buffered) {
        const bytes = Buffer.allocUnsafe(this.size);
        let position = 0;
        while (position < bytes.length) {
          const count = fs.readSync(this.fd, bytes, position, bytes.length - position, position);
          if (!count) throw new Error('session file truncated during history read');
          position += count;
        }
        this.buffered = bytes.toString('utf8').split('\n').flatMap((line) => {
          const row = parseRow(line);
          return row ? [row] : [];
        });
      }
      yield* this.buffered;
      return;
    }

    // Scan each new byte once. Keep fragments until LF, then decode/parse once.
    // Decoding a complete line also preserves UTF-8 characters split across chunks.
    let fragments: Buffer[] = [];
    let length = 0;
    let position = 0;
    while (position < this.size) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, this.size - position));
      const count = fs.readSync(this.fd, chunk, 0, chunk.length, position);
      if (!count) throw new Error('session file truncated during history read');
      position += count;
      let start = 0;
      while (start < count) {
        const newline = chunk.subarray(0, count).indexOf(10, start);
        const end = newline < 0 ? count : newline;
        const fragment = chunk.subarray(start, end);
        fragments.push(fragment);
        length += fragment.length;
        if (newline < 0) break;
        const row = parseRow((fragments.length === 1 ? fragment : Buffer.concat(fragments, length)).toString('utf8'));
        fragments = [];
        length = 0;
        if (row) yield row;
        start = newline + 1;
      }
    }
    if (length) {
      const row = parseRow(Buffer.concat(fragments, length).toString('utf8'));
      if (row) yield row;
    }
  }

  close(): void { fs.closeSync(this.fd); }
}

interface SnapshotScope {
  sources: Map<string, JsonLineSnapshot>;
  bytes: number;
  offloadLarge: boolean;
}
let scope: SnapshotScope | undefined;

/** Synchronous scope: every pass reuses the same fd and initial byte boundary. */
export function withSessionHistorySnapshot<T>(read: () => T, offloadLarge = false): T {
  if (scope) return read();
  const current: SnapshotScope = { sources: new Map(), bytes: 0, offloadLarge };
  scope = current;
  try { return read(); }
  finally {
    scope = undefined;
    for (const source of current.sources.values()) source.close();
  }
}

export function sessionRows(file: string): () => Iterable<Row> {
  if (!scope) {
    // Standalone helpers use one pass; the public history readers use a scope.
    return function* () {
      const source = new JsonLineSnapshot(file);
      try { yield* source.rows(); } finally { source.close(); }
    };
  }
  let source = scope.sources.get(file);
  if (!source) {
    source = new JsonLineSnapshot(file);
    scope.sources.set(file, source);
    scope.bytes += source.size;
  }
  if (scope.offloadLarge && scope.bytes > STREAM_SESSION_BYTES) {
    throw new HistoryWorkerRequired('large session history requires a worker');
  }
  return () => source.rows();
}
