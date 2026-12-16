import { readNativeHooks } from './plugin-native-hooks.js';
export type { NativeHookReport as CodexHookReport } from './plugin-native-hooks.js';

export function readCodexHooks(providerHome: string, cwd: string) {
  return readNativeHooks('codex', providerHome, cwd);
}
