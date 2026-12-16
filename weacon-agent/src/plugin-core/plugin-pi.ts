import fs from 'node:fs';
import path from 'node:path';
import { removeInactiveManagedSkills } from '../managed-skills.js';
import { atomicWrite, hash, installSkills, skillsPresent, uninstallSkills, type PluginManifest } from './plugin-config.js';
import type { PluginAgent, PluginBroker } from './plugin-broker.js';
import type { PluginAction, PluginResult } from './plugin-engine.js';

export async function piPlugin(action: PluginAction, home: string, file: string, manifest: PluginManifest | null,
  broker: PluginBroker, agent?: PluginAgent): Promise<PluginResult> {
  const result = (status: PluginResult['status'], message?: string): PluginResult => ({ provider: 'pi', providerHome: home, status, message, agentId: agent?.agentId });
  if (action === 'uninstall') {
    if (!manifest) return result('uninstalled');
    atomicWrite(file, JSON.stringify({ ...manifest, disabled: true }));
    const extension = manifest.hookFile;
    if (extension && fs.lstatSync(extension, { throwIfNoEntry: false })?.isFile()
      && hash(fs.readFileSync(extension, 'utf8')) === manifest.hookHash) fs.unlinkSync(extension);
    uninstallSkills(manifest.skills);
    try { await broker.configure('pi', home, false); fs.unlinkSync(file); }
    catch { return { ...result('uninstalled', 'Extension removed; durable revocation retained until Agent reconnects'), cleanupPending: true }; }
    return result('uninstalled');
  }
  if (!agent?.connected || !agent.visible) return result('offline', 'Connect weacon-agent first');
  if (!agent.supportedProviders?.includes('pi') || !agent.resources.piExtensionSource) return result('unsupported', 'Upgrade Platform and Agent before enabling Pi local conversations');
  if (action === 'install') {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const directory = path.join(home, 'extensions');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Pi extensions directory is a symlink');
    const extension = path.join(directory, 'weacon-local.ts');
    const source = agent.resources.piExtensionSource;
    try {
      const stat = fs.lstatSync(extension);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Preserve non-file Pi extension; reconcile it before installing');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (fs.existsSync(extension) && fs.readFileSync(extension, 'utf8') !== source
      && (!manifest || hash(fs.readFileSync(extension, 'utf8')) !== manifest.hookHash)) throw new Error('Preserve modified Pi extension; reconcile it before installing');
    const skills = installSkills(home, agent.resources.skills, manifest?.skills);
    removeInactiveManagedSkills(home);
    const next: PluginManifest = { managedBy: 'weacon-cli-plugin', version: 1, provider: 'pi', providerHome: home,
      configFile: path.join(home, 'settings.json'), format: 'json', agentId: agent.agentId, bindingFingerprint: agent.bindingFingerprint,
      hookHash: hash(source), hookFile: extension, entries: [], skills };
    atomicWrite(file, JSON.stringify(next));
    atomicWrite(extension, source);
    await broker.configure('pi', home, true);
    agent = await broker.status();
    manifest = next;
  }
  if (!manifest) return result('not-installed');
  if (manifest.bindingFingerprint !== agent.bindingFingerprint || manifest.agentId !== agent.agentId) return result('installed', 'Device binding changed; reinstall the Pi plugin');
  if (!agent.providers.some(p => p.provider === 'pi' && p.providerHome === home && p.enabled && p.bindingFingerprint === manifest!.bindingFingerprint)) return result('installed', 'Agent has not enabled this Pi Home');
  if (!manifest.hookFile || !fs.existsSync(manifest.hookFile) || hash(fs.readFileSync(manifest.hookFile, 'utf8')) !== manifest.hookHash
    || !skillsPresent(manifest, agent.resources.skills)) return result('installed', 'Pi extension or Skills changed; rerun plugin install');
  return result('ready', 'Open Pi or run /reload to activate local conversation progress and completion notifications');
}
