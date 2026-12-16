import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppServerResponseError } from './app-server-response-error.js';
import { planHookEnabled } from './codex-hook-enabled.js';

type Rpc = (method: string, params: unknown) => Promise<unknown>;
interface Hook {
  key: string;
  source: string;
  sourcePath: string;
  enabled: boolean;
  isManaged: boolean;
  currentHash: string;
  trustStatus: string;
}
interface HookList { data: Array<{ hooks: Hook[] }> }
interface ConfigRead {
  layers: Array<{ name: { type: string; file?: string }; version: string; disabledReason: string | null; config?: unknown }> | null;
}

// Task homes share one config file. Serialize our edits across their managers;
// Codex's expectedVersion also protects edits made by other processes.
const writes = new Map<string, Promise<void>>();

function realFile(file: string): string | undefined {
  try { return fs.realpathSync(file); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code))) return undefined;
    throw error;
  }
}

function unsupported(error: unknown): boolean {
  return error instanceof AppServerResponseError && (error.code === -32601
    || /unknown variant [`'"]hooks\/list[`'"]/.test(error.message));
}

export class CodexGlobalHookTrust {
  private unavailable = false;
  private appliedFingerprint: string | undefined;

  async ensure(rpc: Rpc, codexHome: string, cwd: string,
    sharedHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): Promise<void> {
    if (this.unavailable) return;
    const configFile = realFile(path.join(sharedHome, 'config.toml'));
    if (!configFile || realFile(path.join(codexHome, 'config.toml')) !== configFile) return;
    const sources = new Set<string>([configFile]);
    const hooksFile = realFile(path.join(sharedHome, 'hooks.json'));
    if (hooksFile) sources.add(hooksFile);
    const previous = writes.get(configFile) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      if (this.unavailable) return;
      for (let attempt = 0; attempt <= 3; attempt++) {
        let response: HookList;
        try { response = await rpc('hooks/list', { cwds: [cwd] }) as HookList; }
        catch (error) {
          if (!unsupported(error)) throw error;
          this.unavailable = true;
          console.warn('[weacon-agent] Codex hooks/list unavailable; global hooks retain native trust behavior');
          return;
        }
        const globalHooks = response.data.flatMap((entry) => entry.hooks).filter((hook) =>
          hook.source === 'user' && !hook.isManaged
          && typeof hook.key === 'string' && /^sha256:[a-f0-9]{64}$/.test(hook.currentHash)
          && typeof hook.sourcePath === 'string' && sources.has(realFile(hook.sourcePath) ?? ''));
        const config = await rpc('config/read', { cwd, includeLayers: true }) as ConfigRead;
        const layer = config.layers?.find((item) => item.name.type === 'user'
          && item.name.file && realFile(item.name.file) === configFile && !item.disabledReason);
        const enablePlan = planHookEnabled(globalHooks, layer?.config, codexHome, sharedHome);
        const fingerprint = JSON.stringify(globalHooks.map((hook) => [hook.key, hook.currentHash, enablePlan.enabled.get(hook.key)]).sort());
        const hooks = globalHooks.filter((hook) => enablePlan.enabled.get(hook.key) && ['untrusted', 'modified'].includes(hook.trustStatus));
        if (!hooks.length && !enablePlan.edits.length && (this.appliedFingerprint === undefined || this.appliedFingerprint === fingerprint)) {
          enablePlan.commit();
          this.appliedFingerprint = fingerprint;
          return;
        }
        if (attempt === 3) throw new Error('Codex global hooks changed repeatedly while granting trust; retry the turn');
        if (!layer?.version) throw new Error('Codex global hook trust: user config version is unavailable');
        enablePlan.prepare();
        try {
          await rpc('config/batchWrite', {
            filePath: configFile,
            expectedVersion: layer.version,
            reloadUserConfig: true,
            edits: [...enablePlan.edits, ...hooks.map((hook) => ({
              keyPath: `hooks.state.${JSON.stringify(hook.key)}.trusted_hash`,
              value: hook.currentHash,
              mergeStrategy: 'upsert',
            }))],
          });
          // Loaded threads retain their hook definitions across thread/resume.
          // Reload is necessary for updated hooks to run on subsequent turns.
          this.appliedFingerprint = fingerprint;
          enablePlan.commit();
        } catch (error) {
          if (!(error instanceof AppServerResponseError) || !/version|conflict/i.test(error.message)) throw error;
          enablePlan.conflict();
          if (attempt === 2) throw error;
        }
      }
    });
    writes.set(configFile, operation);
    try { await operation; }
    finally { if (writes.get(configFile) === operation) writes.delete(configFile); }
  }
}
