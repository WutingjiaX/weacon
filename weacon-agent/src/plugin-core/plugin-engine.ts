import { piPlugin } from './plugin-pi.js';
import { removeInactiveManagedSkills } from '../managed-skills.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { weaconPluginRoot, createPluginBroker, type PluginAgent, type PluginBroker, type Provider } from './plugin-broker.js';
import { readCodexHooks, type CodexHookReport } from './plugin-codex.js';
import { readTraexHooks } from './plugin-traex.js';
import { nativeHookEnv } from './plugin-native-hooks.js';
import { atomicWrite, configTarget, hash, hookEntries, hooksPresent, installHookResource, installSkills, pluginToolEntry, pluginToolsPresent, providerRoot, readConfig, readManifest, record, skillsPresent, uninstallSkills, withFileLock, writeHooks, writePluginTools, type PluginManifest } from './plugin-config.js';

export const agentToolServerPath = fileURLToPath(new URL('../mcp/local-agent-server.js', import.meta.url));

export type PluginAction = 'install' | 'status' | 'doctor' | 'uninstall';
export interface PluginResult {
  provider: Provider;
  providerHome: string;
  status: 'ready' | 'needs-trust' | 'installed' | 'not-installed' | 'unsupported' | 'failed' | 'offline' | 'uninstalled';
  message?: string;
  agentId?: string;
  cleanupPending?: boolean;
  localAgentTools?: 'configured' | 'unavailable';
}
export interface PluginOptions { provider?: string[]; json?: boolean; requireCurrentHook?: boolean }
export interface PluginDependencies {
  home?: string;
  /** Internal reconcile already owns the machine plugin lock. */
  lockHeld?: boolean;
  /** Remote uninstall may only remove the current device binding's installation. */
  boundUninstall?: boolean;
  env?: NodeJS.ProcessEnv;
  broker?: PluginBroker;
  probe?: (provider: Provider) => string;
  codexHooks?: (home: string, cwd: string) => Promise<CodexHookReport>;
  traexHooks?: (home: string, cwd: string) => Promise<CodexHookReport>;
}
function providers(selected?: string[]): Provider[] {
  if (!selected?.length) return ['claude-code', 'codex'];
  const names = [...new Set(selected.flatMap(value => value.split(',')))];
  if (names.some(name => !['claude-code', 'codex', 'traex', 'pi'].includes(name))) throw new Error('--provider accepts claude-code, codex, traex and pi');
  return names as Provider[];
}
function probeVersion(provider: Provider): string {
  try {
    if (provider === 'traex') {
      execFileSync('traex', ['-h'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'], env: nativeHookEnv('traex') });
      // Help is TraeX's availability contract; older releases do not expose a version.
      return 'available';
    }
    const output = execFileSync(provider === 'pi' ? 'pi' : provider === 'codex' ? 'codex' : 'claude', ['--version'], {
      encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WEACON_INTERNAL_PROCESS: '1' },
    });
    const version = output.match(/\d+\.\d+\.\d+/)?.[0];
    if (!version) throw new Error('unrecognized version');
    if (provider === 'pi' && version.split('.').map(Number).reduce((value, part) => value * 1000 + part, 0) < 84001) throw new Error('requires Pi 0.84.1 or later');
    if (provider === 'claude-code' && Number(version.split('.')[0]) < 2) throw new Error('requires Claude Code 2 or later');
    return version;
  } catch { throw new Error(`${provider} is unavailable or unsupported; install/upgrade the native CLI first`); }
}
function ensureConnected(agent: PluginAgent): void {
  if (!agent.connected || !agent.visible) throw new Error('WEACON_NOT_CONNECTED: the local Agent responded, but Platform has not confirmed its binding');
  if (!agent.platformSupported) throw new Error('Platform does not support local chats; upgrade Platform before installing');
  if (!agent.resources || typeof agent.resources.hookSource !== 'string' || !agent.resources.hookSource || !Array.isArray(agent.resources.skills)) throw new Error('Agent plugin resources are unavailable; upgrade weacon-agent');
}
function sourceEquals(a: string, b: string): boolean {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return path.resolve(a) === path.resolve(b); }
}
async function inspect(manifest: PluginManifest, agent: PluginAgent | undefined, offline: string | undefined,
  nativeHooks: NonNullable<PluginDependencies['codexHooks']>): Promise<PluginResult> {
  const base = { provider: manifest.provider, providerHome: manifest.providerHome, agentId: agent?.agentId };
  if (offline || !agent) return { ...base, status: 'offline', message: offline || 'The local Agent did not respond' };
  if (!agent.connected || !agent.visible) return { ...base, status: 'offline', message: 'The local Agent responded, but Platform has not confirmed its binding' };
  if (!agent.platformSupported) return { ...base, status: 'unsupported', message: 'Platform local-chat capability is unavailable' };
  if (manifest.provider === 'traex' && !agent.supportedProviders?.includes('traex')) return { ...base, status: 'unsupported', message: 'Upgrade Platform and weacon-agent before enabling TraeX local chats' };
  if (agent.agentId !== manifest.agentId || agent.bindingFingerprint !== manifest.bindingFingerprint) return { ...base, status: 'installed', message: 'Device binding changed; rerun weacon-agent plugin install' };
  if (!agent.providers?.some(item => item.provider === manifest.provider && item.providerHome === manifest.providerHome
    && item.enabled && item.bindingFingerprint === manifest.bindingFingerprint)) return { ...base, status: 'installed', message: 'Agent has not enabled this Provider Home; rerun plugin install' };
  if (!hooksPresent(manifest)) return { ...base, status: 'installed', message: 'Weacon hook definitions changed or are missing; rerun plugin install' };
  if (!skillsPresent(manifest, agent.resources.skills)) return { ...base, status: 'installed', message: 'Official Skill resources changed or are missing; rerun plugin install' };
  if (manifest.agentTools && !pluginToolsPresent(manifest.agentTools)) return { ...base, status: 'installed', localAgentTools: 'unavailable',
    message: 'Weacon MCP definition is missing or changed; review plugin configuration' };
  if (manifest.provider === 'claude-code') {
    const settings = readConfig(manifest.configFile, manifest.format);
    if (settings.disableAllHooks === true) return { ...base, status: 'unsupported', message: 'Claude hooks are disabled by user policy' };
    return { ...base, status: 'ready' };
  }
  const label = manifest.provider === 'traex' ? 'TraeX' : 'Codex';
  const report = await nativeHooks(manifest.providerHome, os.tmpdir());
  const native = report.data.flatMap(item => item.hooks ?? []).filter(hook => typeof hook.sourcePath === 'string' && sourceEquals(hook.sourcePath, manifest.configFile));
  // Native keys include source:event:group:handler. Match only our exact current entries,
  // using the native command when exposed and its stable source indices otherwise.
  const hooks = record(readConfig(manifest.configFile, manifest.format).hooks);
  const expectedKeys = manifest.entries.map(({ event, handler }) => {
    const groups = hooks[event] as unknown[];
    let suffix = '';
    groups.forEach((group, groupIndex) => (record(group).hooks as unknown[]).forEach((entry, handlerIndex) => {
      if (record(entry).command === handler.command) suffix = `:${event.replace(/[A-Z]/g, (letter, offset: number) => `${offset ? '_' : ''}${letter.toLowerCase()}`)}:${groupIndex}:${handlerIndex}`;
    }));
    return { command: handler.command, suffix };
  });
  const selected = expectedKeys.map(expected => native.find(hook => hook.command === expected.command
    || hook.handler?.command === expected.command || Boolean(expected.suffix && hook.key?.endsWith(expected.suffix))));
  if (selected.some(hook => !hook)) return { ...base, status: 'unsupported', message: `${label} did not load all Weacon hooks; check native /hooks, feature policy and config sources` };
  if (selected.some(hook => !hook!.enabled)) return { ...base, status: 'unsupported', message: `Weacon hooks are disabled in ${label} /hooks or organization policy` };
  if (selected.some(hook => hook!.trustStatus !== 'trusted' && hook!.trustStatus !== 'managed')) return { ...base, status: 'needs-trust', message: `Open ${manifest.provider}, use /hooks and review/trust the Weacon entries; then run plugin doctor` };
  return { ...base, status: 'ready' };
}

export async function runPlugin(action: PluginAction, options: PluginOptions = {}, deps: PluginDependencies = {}): Promise<PluginResult[]> {
  const home = deps.home ?? os.homedir();
  const root = weaconPluginRoot(home);
  const broker = deps.broker ?? createPluginBroker(home);
  const codexHooks = deps.codexHooks ?? readCodexHooks;
  const traexHooks = deps.traexHooks ?? readTraexHooks;
  const selected = providers(options.provider);
  let agent: PluginAgent | undefined;
  let offline: string | undefined;
  try { agent = await broker.status(); } catch (error) { offline = error instanceof Error ? error.message : String(error); }
  if (action === 'install') { if (!agent) throw new Error(offline); ensureConnected(agent); }
  const execute = async (): Promise<PluginResult[]> => {
    const results: PluginResult[] = [];
    for (const provider of selected) {
      const providerHome = providerRoot(provider, home, deps.env ?? process.env);
      const manifestFile = path.join(root, `${provider}-${hash(providerHome).slice(0, 16)}.json`);
      try {
        const old = readManifest(manifestFile);
        if (action === 'uninstall' && deps.boundUninstall && old) {
          if (!agent) throw new Error(offline || '无法确认当前 Agent 绑定');
          if (old.provider !== provider || old.providerHome !== providerHome || old.agentId !== agent.agentId
            || old.bindingFingerprint !== agent.bindingFingerprint) throw new Error('插件属于其他设备绑定，请在开发机上卸载');
        }
        if (old?.disabled && (action === 'status' || action === 'doctor')) {
          results.push({ provider, providerHome, status: 'uninstalled', cleanupPending: true,
            message: 'Durable revocation is active; rerun plugin uninstall when Agent is available to finalize cleanup' });
          continue;
        }
        if (provider === 'pi') {
          if (!old && (action === 'status' || action === 'doctor')) {
            results.push({ provider, providerHome, status: 'not-installed' });
            continue;
          }
          if (action !== 'uninstall') (deps.probe ?? probeVersion)(provider);
          results.push(await piPlugin(action, providerHome, manifestFile, old, broker, agent));
          continue;
        }
        if (action === 'uninstall') {
          let cleanupPending = false;
          let cleanupMessage: string | undefined;
          if (old) {
            // Revoke durably before touching native config. The Agent observes this
            // marker even after a restart while it cannot acknowledge local cleanup.
            atomicWrite(manifestFile, `${JSON.stringify({ ...old, disabled: true }, null, 2)}\n`);
            writeHooks(old.configFile, old.format, old.entries, []);
            if (old.agentTools) writePluginTools(old.agentTools, undefined, true);
            if (old.priorAgentTools) writePluginTools(old.priorAgentTools, undefined, true);
            uninstallSkills(old.skills);
            if (agent) {
              try {
                await broker.configure(provider, old.providerHome, false);
                fs.rmSync(manifestFile, { force: true });
              } catch (error) {
                cleanupPending = true;
                cleanupMessage = error instanceof Error ? error.message : String(error);
              }
            } else cleanupPending = true;
          }
          results.push({ provider, providerHome, status: 'uninstalled', ...(cleanupPending ? { cleanupPending: true,
            message: `Local hooks removed and durable revocation saved; Agent cleanup pending. Rerun plugin uninstall when Agent is available${cleanupMessage ? ` (${cleanupMessage})` : ''}` } : {}) });
          continue;
        }
        let manifest = old;
        if (action === 'install') {
          if (provider === 'traex' && !agent!.supportedProviders?.includes('traex')) throw new Error('Upgrade Platform and weacon-agent before installing TraeX local hooks');
          (deps.probe ?? probeVersion)(provider);
          // TraeX rejects an explicit TRAE_HOME that has never been created.
          if (provider === 'traex') fs.mkdirSync(providerHome, { recursive: true, mode: 0o700 });
          if (provider !== 'claude-code') await (provider === 'traex' ? traexHooks : codexHooks)(providerHome, os.tmpdir());
          const target = old ? { file: old.configFile, format: old.format } : configTarget(provider, providerHome);
          // Validate before writing any plugin resource for this provider.
          const config = readConfig(target.file, target.format);
          if (config.hooks !== undefined && (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks))) throw new Error('Invalid native hooks configuration');
          const source = agent!.resources.hookSource;
          const script = installHookResource(root, provider, providerHome, source);
          const agentTools = agent!.agentTools === 1 && fs.existsSync(agentToolServerPath)
            ? pluginToolEntry(provider, providerHome, home, agentToolServerPath) : undefined;
          const entries = hookEntries(provider, providerHome, script, hash(source), agent!.agentTools === 1);
          const skills = installSkills(providerHome, agent!.resources.skills, old?.skills);
          removeInactiveManagedSkills(providerHome);
          const previousTools = old?.agentTools && pluginToolsPresent(old.agentTools, false) ? old.agentTools : old?.priorAgentTools;
          manifest = { managedBy: 'weacon-cli-plugin', version: 1, provider, providerHome, configFile: target.file, format: target.format,
            agentId: agent!.agentId, bindingFingerprint: agent!.bindingFingerprint, hookHash: hash(source), hookFile: script,
            entries, skills, ...(agentTools ? { agentTools } : {}) };
          // Persist ownership before native config mutation, so failure is recoverable/uninstallable.
          atomicWrite(manifestFile, `${JSON.stringify({ ...manifest, ...(old?.disabled ? { disabled: true } : {}),
            ...(previousTools ? { priorAgentTools: previousTools } : {}),
            entries: [...(old?.entries ?? []), ...entries] }, null, 2)}\n`);
          if (agentTools) writePluginTools(agentTools, previousTools);
          else if (previousTools) writePluginTools(previousTools, undefined, true);
          writeHooks(target.file, target.format, old?.entries ?? [], entries);
          atomicWrite(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
          await broker.configure(provider, providerHome, true);
          agent = await broker.status();
        }
        if (!manifest) { results.push({ provider, providerHome, status: 'not-installed', ...(offline ? { message: offline } : {}) }); continue; }
        if (action !== 'install' && agent?.connected && agent.visible) (deps.probe ?? probeVersion)(provider);
        const source = fs.readFileSync(manifest.hookFile ?? path.join(root, 'hook.cjs'), 'utf8');
        if (hash(source) !== manifest.hookHash) {
          results.push({ provider, providerHome, status: 'installed', message: 'Hook resource changed; rerun plugin install' }); continue;
        }
        const result = await inspect(manifest, agent, offline, provider === 'traex' ? traexHooks : codexHooks);
        if (result.status === 'ready' && manifest.agentTools) result.localAgentTools = 'configured';
        if (result.status === 'ready' && agent && hash(agent.resources.hookSource) !== manifest.hookHash) {
          if (options.requireCurrentHook) result.status = 'installed';
          result.message = 'The installed immutable adapter remains active; a newer adapter is available through plugin install';
        }
        results.push(result);
      } catch (error) {
        results.push({ provider, providerHome, status: 'failed', message: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  };
  if (action === 'install' || action === 'uninstall') {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) throw new Error(`Unsafe plugin directory: ${root}`);
    fs.chmodSync(root, 0o700);
    return deps.lockHeld ? execute() : withFileLock(path.join(root, 'manifest'), execute);
  }
  return execute();
}
