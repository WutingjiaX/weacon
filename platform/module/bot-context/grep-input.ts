import { BotContextError } from './access';
import type { BotContextListOptions } from './list';

export interface BotGrepOptions {
  patterns: string[]; match: 'any' | 'all'; role: 'user' | 'assistant' | 'tool' | 'all' | 'visible'; ignoreCase: boolean;
}
export type BotGrepQuery = BotGrepOptions & BotContextListOptions;
export function parseBotGrepOptions(input: Record<string, unknown>): BotGrepOptions {
  if (!Array.isArray(input.patterns) || input.patterns.length < 1 || input.patterns.length > 8
    || input.patterns.some(p => typeof p !== 'string' || !p.trim() || Array.from(p).length > 200 || /[\x00-\x1f\x7f]/.test(p))) throw new BotContextError('patterns must contain 1–8 literal strings of 1–200 characters');
  const match = input.match ?? 'any', role = input.role ?? 'visible', ignoreCase = input.ignoreCase ?? false;
  if (!['any', 'all'].includes(String(match)) || !['visible', 'user', 'assistant', 'tool', 'all'].includes(String(role)) || typeof ignoreCase !== 'boolean') throw new BotContextError('invalid match, role or ignoreCase');
  return { patterns: [...new Set(input.patterns as string[])], match, role, ignoreCase } as BotGrepOptions;
}
