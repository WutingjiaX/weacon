import path from 'node:path';

export const LOCAL_PROVIDERS = ['claude-code', 'codex', 'traex', 'pi', 'dsh', 'antigravity'] as const;
export function isLocalPromptRelayProvider(value: unknown): value is 'dsh' | 'antigravity' {
  return value === 'dsh' || value === 'antigravity';
}
export type LocalProvider = typeof LOCAL_PROVIDERS[number];

export function isLocalProvider(value: unknown): value is LocalProvider {
  return typeof value === 'string' && LOCAL_PROVIDERS.includes(value as LocalProvider);
}

export function nativeStorageRoot(home: string, provider: LocalProvider): string {
  return path.join(home, ...(provider === 'claude-code' ? ['projects']
    : provider === 'traex' ? ['cli', 'sessions'] : provider === 'antigravity' ? ['brain'] : ['sessions']));
}
