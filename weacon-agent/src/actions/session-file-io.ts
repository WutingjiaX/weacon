import crypto from 'node:crypto';
import fs from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BUFFER_BYTES = 768 * 1024;

/** Read complete JSONL records from the initial byte range of a checked inode. */
export async function* sessionJsonlSnapshot(
  source: string,
  expected: { dev: number; ino: number },
  start = 0,
  signal?: AbortSignal,
): AsyncGenerator<{ row: Record<string, unknown> | undefined; offset: number; size: number }> {
  signal?.throwIfAborted();
  const file = await fs.promises.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || start > stat.size) {
      throw new Error('native session identity changed');
    }
    let position = start;
    let fragments: Buffer[] = [];
    let length = 0;
    while (position < stat.size) {
      signal?.throwIfAborted();
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, stat.size - position));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (!bytesRead) throw new Error('native session truncated during snapshot read');
      const bytes = buffer.subarray(0, bytesRead);
      let from = 0;
      while (from < bytesRead) {
        const newline = bytes.indexOf(10, from);
        const end = newline < 0 ? bytesRead : newline;
        const fragment = bytes.subarray(from, end);
        fragments.push(fragment);
        length += fragment.length;
        if (newline < 0) break;
        const line = (fragments.length === 1 ? fragment : Buffer.concat(fragments, length)).toString('utf8');
        fragments = [];
        length = 0;
        let row: Record<string, unknown> | undefined;
        try {
          const value: unknown = JSON.parse(line);
          if (value && typeof value === 'object' && !Array.isArray(value)) row = value as Record<string, unknown>;
        } catch { /* Preserve the history readers' existing behavior for malformed records. */ }
        signal?.throwIfAborted();
        yield { row, offset: position + newline + 1, size: stat.size };
        from = newline + 1;
      }
      position += bytesRead;
    }
    // Leave a partial trailing record for the next snapshot.
  } finally { await file.close(); }
}

/** Copy the initial byte range of one inode, hashing with bounded async IO. */
export async function copySessionSnapshot(source: string, target: string, signal?: AbortSignal): Promise<{
  byteSize: number;
  sha256: string;
  snapshotAt: string;
}> {
  signal?.throwIfAborted();
  const file = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const temp = `${target}.${crypto.randomUUID()}.part`;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size <= 0) throw new Error('invalid source session');
    const snapshotAt = new Date().toISOString();
    const hash = crypto.createHash('sha256');
    let byteSize = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        byteSize += chunk.length;
        callback(null, chunk);
      },
    });
    await pipeline(
      file.createReadStream({ start: 0, end: stat.size - 1, autoClose: false, highWaterMark: BUFFER_BYTES }),
      meter,
      fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    if (byteSize !== stat.size) throw new Error('source session was truncated while exporting');
    signal?.throwIfAborted();
    await fs.promises.rename(temp, target);
    return { byteSize, sha256: hash.digest('hex'), snapshotAt };
  } finally {
    await file.close();
    await fs.promises.rm(temp, { force: true });
  }
}

export async function sha256SessionFile(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: BUFFER_BYTES })) hash.update(chunk);
  return hash.digest('hex');
}
