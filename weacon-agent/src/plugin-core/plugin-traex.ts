import { readNativeHooks } from './plugin-native-hooks.js';

export function readTraexHooks(providerHome: string, cwd: string) {
  return readNativeHooks('traex', providerHome, cwd);
}
