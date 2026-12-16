import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { openSessionDownloadSnapshot } from './session-download-export.js';
import { sessionGrepTexts } from './session-grep-text.js';
import type { ActionResult } from './index.js';

export interface SessionGrepOptions { patterns: string[]; match: 'any' | 'all'; role: 'user' | 'assistant' | 'tool' | 'all' | 'visible'; ignoreCase: boolean }
export function parseSessionGrepOptions(input: Record<string, unknown>): SessionGrepOptions {
  if (!Array.isArray(input.patterns) || !input.patterns.length || input.patterns.length > 8
    || input.patterns.some(p => typeof p !== 'string' || !p.trim() || Array.from(p).length > 200 || /[\x00-\x1f\x7f]/.test(p))) throw new Error('patterns must contain 1–8 literal strings of 1–200 characters');
  const match = input.match ?? 'any', role = input.role ?? 'visible', ignoreCase = input.ignoreCase ?? false;
  if (!['any', 'all'].includes(String(match)) || !['user', 'assistant', 'tool', 'all', 'visible'].includes(String(role)) || typeof ignoreCase !== 'boolean') throw new Error('invalid match, role or ignoreCase');
  return { patterns: [...new Set(input.patterns as string[])], match, role, ignoreCase } as SessionGrepOptions;
}

/** One bounded page, pinned to an existing private export, with a byte/record continuation. */
export async function sessionGrep(payload: Record<string, unknown>): Promise<ActionResult> {
  let file: fs.promises.FileHandle | undefined;
  try {
    const options = parseSessionGrepOptions(payload);
    if (payload.probe === true) return { ok: true, type: 'chat-search', result: { grepVersion: 1 } };
    const limit = payload.limit ?? 20, start = payload.offset ?? 0, firstRecord = payload.record ?? 1;
    if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 100 || !Number.isSafeInteger(start) || Number(start) < 0
      || !Number.isSafeInteger(firstRecord) || Number(firstRecord) < 1) throw new Error('invalid grep range');
    const opened = await openSessionDownloadSnapshot(payload);
    file = opened.file;
    const state = opened.state;
    if (Number(start) > state.byteSize!) throw new Error('invalid snapshot offset');
    const hits: Record<string, unknown>[] = [], reasons = new Set<string>();
    const folded = options.patterns.map(p => options.ignoreCase ? p.toLowerCase() : p);
    const deadline = Date.now() + 2_000, maxLine = 2 * 1024 * 1024, budget = 32 * 1024 * 1024;
    let position = Number(start), record = Number(firstRecord), bytes = 0, pending: Buffer[] = [], pendingBytes = 0, oversized = false;
    let lineStart = position, done = false, skipping = payload.skipRecord === true;
    const consume = () => {
      if (skipping) { reasons.add('oversized-record'); return; }
      if (oversized) { reasons.add('oversized-record'); return; }
      const text = Buffer.concat(pending, pendingBytes).toString('utf8');
      if (!text.trim()) return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { reasons.add('invalid-or-incomplete-record'); return; }
      for (const body of sessionGrepTexts(state.provider, parsed, state.sessionId)) {
        if (options.role === 'visible' ? body.role === 'tool' : options.role !== 'all' && options.role !== body.role) continue;
        const haystack = options.ignoreCase ? body.text.toLowerCase() : body.text;
        const matched = folded.map((p, i) => haystack.includes(p) ? options.patterns[i] : null).filter((p): p is string => p !== null);
        if (!matched.length || options.match === 'all' && matched.length !== folded.length) continue;
        const at = Math.max(0, haystack.indexOf(options.ignoreCase ? matched[0].toLowerCase() : matched[0]));
        const from = Math.max(0, at - 100), to = Math.min(body.text.length, at + 500);
        const snippet = `${from ? '…' : ''}${body.text.slice(from, to).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')}${to < body.text.length ? '…' : ''}`;
        hits.push({ role: body.role, snippet, matchedPatterns: matched, location: { record, textField: body.textField },
          hitId: createHash('sha256').update(`${state.exportId}:${record}:${body.textField}`).digest('hex') });
        break; // one hit per native record; the continuation cannot repeat this record
      }
    };
    const chunk = Buffer.alloc(64 * 1024);
    while (position < state.byteSize! && !done) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, state.byteSize! - position), position);
      if (!bytesRead) throw new Error('snapshot truncated');
      let begin = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (chunk[i] !== 10) continue;
        const part = chunk.subarray(begin, i);
        pendingBytes += part.length;
        if (pendingBytes > maxLine) oversized = true;
        if (!oversized) pending.push(Buffer.from(part));
        consume(); record++; pending = []; pendingBytes = 0; oversized = false; skipping = false;
        lineStart = position + i + 1; begin = i + 1;
        if (hits.length >= Number(limit) || bytes + i + 1 >= budget || Date.now() >= deadline) { position = lineStart; done = true; break; }
      }
      if (done) break;
      const tail = chunk.subarray(begin, bytesRead);
      pendingBytes += tail.length;
      if (pendingBytes > maxLine) { oversized = true; pending = []; }
      if (!oversized) pending.push(Buffer.from(tail));
      position += bytesRead; bytes += bytesRead;
      // A giant line must not monopolize the event loop or heap. Resume it on a later page.
      if (Date.now() >= deadline || bytes >= budget) {
        if (position < state.byteSize!) {
          if (oversized || skipping) { skipping = true; reasons.add('oversized-record'); }
          else position = lineStart;
          reasons.add('record-budget'); break;
        }
      }
    }
    if (position === state.byteSize! && pendingBytes) { consume(); record++; }
    const hasMore = position < state.byteSize!;
    if (hasMore && hits.length < Number(limit)) reasons.add('scan-budget');
    return { ok: true, type: 'chat-search', result: { grepVersion: 1, hits, snapshotId: state.exportId, snapshotAt: state.snapshotAt,
      sha256: state.sha256, scannedBytes: position - Number(start), hasMore, nextOffset: hasMore ? position : null,
      nextRecord: hasMore ? record : null, nextSkipRecord: hasMore && skipping, partialReasons: [...reasons] } };
  } catch (error) { return { ok: false, type: 'chat-search', error: error instanceof Error ? error.message : String(error) }; }
  finally { await file?.close(); }
}
