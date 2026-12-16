import type { ChatSettings } from '../tasks/registry';
import type { ChatProvider } from '../tasks/providers';

export function groupTaskFullAccess(provider: ChatProvider, settings: ChatSettings): boolean {
  return provider === 'claude-code' && settings.claudePermissionMode
    ? settings.claudePermissionMode === 'fullAccess' : settings.subagentFullAccess === true;
}

/** A queued turn may inherit restrictions, never a later grant of extra access. */
export function groupTaskTurnPermissions(provider: ChatProvider, settings: ChatSettings, requested: boolean) {
  const fullAccess = requested && groupTaskFullAccess(provider, settings);
  if (provider !== 'claude-code') return { settings, fullAccess };
  const mode = settings.claudePermissionMode;
  return { fullAccess, settings: { ...settings,
    claudePermissionMode: settings.collaborationMode === 'plan' ? 'plan' as const
      : mode && mode !== 'fullAccess' ? mode : fullAccess ? 'fullAccess' as const : 'manual' as const,
  } };
}
