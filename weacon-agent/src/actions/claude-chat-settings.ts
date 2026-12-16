import fs from 'node:fs';
import path from 'node:path';
import { claudeChatSettingsFile } from './provider-homes.js';
import { normalizeClaudeEffort, type ClaudeEffort } from './claude-effort.js';

export const CLAUDE_MODELS = [
  { id: 'default', displayName: '默认模型' },
  { id: 'sonnet', displayName: 'Sonnet' },
  { id: 'opus', displayName: 'Opus' },
  { id: 'haiku', displayName: 'Haiku' },
] as const;

export interface ClaudeChatSettings {
  version: 1;
  model?: string;
  effort?: ClaudeEffort;
  updatedAt: string;
}

export function normalizeClaudeModel(value: unknown): string | undefined {
  const requested = String(value ?? '').trim().toLocaleLowerCase();
  if (requested === 'default') return undefined;
  if (!CLAUDE_MODELS.some((model) => model.id === requested)) {
    throw new Error(`unsupported Claude model: ${requested || '(empty)'}`);
  }
  return requested;
}

export function readClaudeChatSettings(taskId: string, chatId: string): ClaudeChatSettings {
  const file = claudeChatSettingsFile(taskId, chatId);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { version: 1, updatedAt: new Date(0).toISOString() };
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (parsed.version !== 1 || typeof parsed.updatedAt !== 'string') {
    throw new Error(`invalid Claude chat settings: ${file}`);
  }
  return {
    version: 1,
    model: parsed.model === undefined ? undefined : normalizeClaudeModel(parsed.model),
    effort: parsed.effort === undefined ? undefined : normalizeClaudeEffort(parsed.effort),
    updatedAt: parsed.updatedAt,
  };
}

export function writeClaudeChatModel(taskId: string, chatId: string, value: unknown): ClaudeChatSettings {
  const model = normalizeClaudeModel(value);
  const settings: ClaudeChatSettings = { ...readClaudeChatSettings(taskId, chatId), version: 1, model, updatedAt: new Date().toISOString() };
  return writeClaudeChatSettings(taskId, chatId, settings);
}

export function writeClaudeChatEffort(taskId: string, chatId: string, value: unknown): ClaudeChatSettings {
  const effort = normalizeClaudeEffort(value);
  return writeClaudeChatSettings(taskId, chatId, {
    ...readClaudeChatSettings(taskId, chatId), version: 1, effort, updatedAt: new Date().toISOString(),
  });
}

function writeClaudeChatSettings(taskId: string, chatId: string, settings: ClaudeChatSettings): ClaudeChatSettings {
  const file = claudeChatSettingsFile(taskId, chatId);
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return settings;
}
