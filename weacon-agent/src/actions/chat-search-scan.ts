import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { checkBudget, type SearchBudget } from './chat-search-locator.js';

export interface OpenSession {
  chatId: string;
  file: fs.FileHandle;
  size: number;
}
export interface SearchMatch { chatId: string; lineNumber: number; snippet: string }

/** rg emits filenames only, never unbounded matching lines. Inherited descriptors pin verified inodes. */
export async function prefilterSessions(files: OpenSession[], query: string, budget: SearchBudget): Promise<Set<number> | null> {
  if (!files.length || (process.platform !== 'linux' && process.platform !== 'darwin')) return null;
  const prefix = process.platform === 'linux' ? '/proc/self/fd/' : '/dev/fd/';
  return new Promise((resolve) => {
    const child = spawn('rg', [
      '--no-config', '--text', '--mmap', '--files-with-matches', '--null', '--fixed-strings', '--ignore-case',
      '--threads', '2', '--max-count', '1', '-e', query, '--', ...files.map((_, index) => `${prefix}${index + 3}`),
    ], { stdio: ['ignore', 'pipe', 'ignore', ...files.map((entry) => entry.file.fd)] });
    let output = '';
    let stopped = false;
    const timer = setTimeout(() => { stopped = true; child.kill('SIGKILL'); }, Math.max(1, budget.deadline - Date.now()));
    child.stdout!.on('data', (data: Buffer) => {
      output += data.toString('utf8');
      if (output.length > 32_000) { stopped = true; child.kill('SIGKILL'); }
    });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stopped) { budget.reasons.add(Date.now() >= budget.deadline ? 'deadline' : 'output-limit'); resolve(new Set()); return; }
      if (code !== 0 && code !== 1) { resolve(null); return; }
      const matched = new Set<number>();
      for (const name of output.split('\0')) {
        if (!name.startsWith(prefix)) continue;
        const index = Number(name.slice(prefix.length)) - 3;
        if (Number.isInteger(index) && index >= 0 && index < files.length) matched.add(index);
      }
      resolve(matched);
    });
  });
}

function chars(value: string, max: number): string { return Array.from(value).slice(0, max).join(''); }
function clean(value: string): string { return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim(); }

/** Fixed chunks + small rolling context, even for one JSONL line hundreds of MB long. */
export async function scanSession(entry: OpenSession, query: string, limit: number, budget: SearchBudget): Promise<{ matches: SearchMatch[]; capped: boolean }> {
  const matches: SearchMatch[] = [];
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  let lineNumber = 1;
  let tail = '';
  let lineOffset = 0;
  let matchedLine = false;
  let pending: { left: string; text: string; right: string; before: boolean } | undefined;
  function flush(after: boolean): void {
    if (!pending) return;
    const snippet = `${pending.before ? '…' : ''}${pending.left}${pending.text}${chars(pending.right, 80)}${after ? '…' : ''}`;
    matches.push({ chatId: entry.chatId, lineNumber, snippet: clean(snippet) });
    pending = undefined;
  }
  function segment(value: string, lineEnd: boolean): void {
    if (pending) {
      pending.right = chars(pending.right + value, 81);
      if (Array.from(pending.right).length > 80 || lineEnd) flush(Array.from(pending.right).length > 80);
    } else if (!matchedLine) {
      const combined = tail + value;
      const match = expression.exec(combined);
      if (match) {
        const leftChars = Array.from(combined.slice(0, match.index));
        pending = { left: leftChars.slice(-80).join(''), text: match[0], right: chars(combined.slice(match.index + match[0].length), 81), before: lineOffset > tail.length || leftChars.length > 80 };
        matchedLine = true;
        if (Array.from(pending.right).length > 80 || lineEnd) flush(Array.from(pending.right).length > 80);
      }
      tail = combined.slice(-(query.length * 2 + 160));
    }
    lineOffset += value.length;
    if (lineEnd) { flush(false); lineNumber += 1; tail = ''; lineOffset = 0; matchedLine = false; }
  }
  while (position < entry.size && matches.length < limit) {
    checkBudget(budget);
    const { bytesRead } = await entry.file.read(buffer, 0, Math.min(buffer.length, entry.size - position), position);
    if (!bytesRead) { budget.reasons.add('changed-session'); break; }
    position += bytesRead;
    const parts = decoder.write(buffer.subarray(0, bytesRead)).split('\n');
    for (let index = 0; index < parts.length; index += 1) {
      segment(parts[index], index < parts.length - 1);
      if (matches.length >= limit) break;
    }
  }
  if (matches.length < limit) { segment(decoder.end(), true); }
  return { matches, capped: matches.length >= limit };
}
