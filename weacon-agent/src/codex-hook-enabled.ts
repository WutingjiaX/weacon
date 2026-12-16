import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

interface Hook { key: string; sourcePath: string; enabled: boolean }
export interface HookEdit { keyPath: string; value: string | boolean; mergeStrategy: 'upsert' }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function realFile(file: string): string | undefined {
  try { return fs.realpathSync(file); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code))) return undefined;
    throw error;
  }
}

function globallyDisabled(hook: Hook, state: Record<string, unknown>, sharedHome: string): boolean {
  if (!hook.key.startsWith(`${hook.sourcePath}:`)) return false;
  const suffix = hook.key.slice(hook.sourcePath.length);
  const source = realFile(hook.sourcePath);
  const shared = realFile(sharedHome);
  return Object.entries(state).some(([key, value]) => {
    if (!key.endsWith(suffix) || record(value).enabled !== false) return false;
    const file = key.slice(0, -suffix.length);
    // Task symlinks share the source file but have a different parent directory.
    // Only the global home (including its path aliases) supplies global policy.
    return realFile(file) === source && realFile(path.dirname(file)) === shared;
  });
}

/** Remember only disables applied by Weacon so a global re-enable can undo
 * those after restart without clearing independent Task-local disables. */
export function planHookEnabled(hooks: Hook[], config: unknown, codexHome: string, sharedHome: string) {
  const file = path.join(codexHome, 'weacon-global-hook-disables.json');
  let inherited: Record<string, unknown>;
  try { inherited = record(JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    inherited = {};
  }
  const before = { ...inherited };
  const after: Record<string, unknown> = {};
  const state = record(record(record(config).hooks).state);
  const enabled = new Map<string, boolean>();
  const edits: HookEdit[] = [];
  for (const hook of hooks) {
    const disabled = globallyDisabled(hook, state, sharedHome);
    const ownsDisable = inherited[hook.key] === true;
    const desired = disabled ? false : ownsDisable ? true : hook.enabled;
    enabled.set(hook.key, desired);
    if (disabled && (ownsDisable || hook.enabled)) {
      before[hook.key] = true;
      after[hook.key] = true;
    }
    if (desired !== hook.enabled) edits.push({
      keyPath: `hooks.state.${JSON.stringify(hook.key)}.enabled`, value: desired, mergeStrategy: 'upsert',
    });
  }
  let saved = JSON.stringify(inherited);
  const save = (value: Record<string, unknown>) => {
    const content = JSON.stringify(value);
    if (content === saved) return;
    if (!Object.keys(value).length) fs.rmSync(file, { force: true });
    else {
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, `${content}\n`, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
      } finally { fs.rmSync(temporary, { force: true }); }
    }
    saved = content;
  };
  return {
    enabled, edits,
    // Write provenance before config mutation so a crash after a successful
    // mutation cannot leave an inherited disable permanently stuck.
    prepare: () => save(before),
    commit: () => save(after),
    conflict: () => save(inherited),
  };
}
