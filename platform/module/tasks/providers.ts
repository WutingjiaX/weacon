export const CHAT_PROVIDERS = ['claude-code', 'codex', 'traex', 'pi', 'dsh', 'antigravity'] as const;
export type ChatProvider = typeof CHAT_PROVIDERS[number];

export const DEFAULT_AGENT_PROVIDER: ChatProvider = 'claude-code';

export function isChatProvider(value: unknown): value is ChatProvider {
  return typeof value === 'string' && CHAT_PROVIDERS.includes(value as ChatProvider);
}

export function providerAction(provider: ChatProvider): 'task-chat-send' | 'task-chat-send-codex' | 'task-chat-send-traex' | 'task-chat-send-pi' | 'task-chat-send-dsh' | 'task-chat-send-antigravity' {
  if (provider === 'antigravity') return 'task-chat-send-antigravity';
  if (provider === 'dsh') return 'task-chat-send-dsh';
  if (provider === 'codex') return 'task-chat-send-codex';
  if (provider === 'traex') return 'task-chat-send-traex';
  if (provider === 'pi') return 'task-chat-send-pi';
  return 'task-chat-send';
}

export function questionInteractionAction(provider: unknown): ReturnType<typeof providerAction> | null {
  return isChatProvider(provider) ? providerAction(provider) : null;
}

export function providerLabel(provider: ChatProvider): string {
  if (provider === 'antigravity') return 'Antigravity';
  if (provider === 'dsh') return 'DeepSeek Harness';
  if (provider === 'codex') return 'Codex';
  if (provider === 'traex') return 'TraeX';
  if (provider === 'pi') return 'Pi';
  return 'Claude Code';
}

export function isAppServerProvider(provider: ChatProvider): boolean {
  // Pi is process-per-turn rather than a literal app-server, but it uses the
  // same provider-neutral Platform options/command orchestration path.
  return provider === 'codex' || provider === 'traex' || provider === 'pi' || provider === 'dsh' || provider === 'antigravity';
}
