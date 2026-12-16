import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ClaudeEffort = typeof CLAUDE_EFFORTS[number];

export function normalizeClaudeEffort(value: unknown): ClaudeEffort | undefined {
  const requested = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (requested === 'default') return undefined;
  if (!CLAUDE_EFFORTS.includes(requested as ClaudeEffort)) {
    throw new Error(`unsupported Claude effort: ${requested || '(empty)'}`);
  }
  return requested as ClaudeEffort;
}

/** Only advertise levels explicitly declared by this installed CLI. */
export function parseClaudeEfforts(help: string): ClaudeEffort[] {
  const lines = help.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*--effort\s/.test(line));
  if (start < 0) return [];
  let end = start + 1;
  while (end < lines.length && !/^\s*(?:-\w|--[\w-])/.test(lines[end])) end++;
  const declaration = lines.slice(start, end).join(' ');
  return CLAUDE_EFFORTS.filter((effort) => new RegExp(`\\b${effort}\\b`).test(declaration));
}

const execFileAsync = promisify(execFile);
let cache: { path: string; expiresAt: number; efforts: ClaudeEffort[] } | undefined;
const inflight = new Map<string, Promise<ClaudeEffort[]>>();

export async function supportedClaudeEfforts(): Promise<ClaudeEffort[]> {
  const path = process.env.PATH ?? '';
  if (cache?.path === path && cache.expiresAt > Date.now()) return [...cache.efforts];
  const existing = inflight.get(path);
  if (existing) return [...await existing];
  const pending = (async () => {
    let efforts: ClaudeEffort[] = [];
    try {
      const { stdout } = await execFileAsync('claude', ['--help'], { encoding: 'utf8', timeout: 5000, env: { ...process.env, PATH: path } });
      efforts = parseClaudeEfforts(stdout);
    } catch { /* Missing or older CLI: retain ordinary chats without effort flags. */ }
    cache = { path, expiresAt: Date.now() + 60_000, efforts };
    return efforts;
  })();
  inflight.set(path, pending);
  try { return [...await pending]; }
  finally { inflight.delete(path); }
}

export async function validateClaudeEffortSupport(effort: ClaudeEffort | undefined): Promise<void> {
  if (effort && !(await supportedClaudeEfforts()).includes(effort)) {
    throw new Error(`Claude CLI does not support effort ${effort}; update Claude Code or select default`);
  }
}
