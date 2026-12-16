import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentToolServerPath, runPlugin, type PluginResult } from './plugin-core/plugin-engine.js';
import { weaconPluginRoot, createPluginBroker, type Provider } from './plugin-core/plugin-broker.js';
import { hash, hooksPresent, pluginToolEntry, pluginToolsPresent, readManifest, skillsPresent, withFileLock } from './plugin-core/plugin-config.js';

async function reconcile(checkOnly = false): Promise<PluginResult[]> {
  const home = os.homedir();
  const root = weaconPluginRoot(home);
  const broker = createPluginBroker(home);
  const agent = await broker.status();
  if (!fs.existsSync(root)) return [];
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe plugin directory');
  return withFileLock(path.join(root, 'manifest'), async () => {
    const results: PluginResult[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || !/^(claude-code|codex|traex|pi)-[a-f0-9]{16}\.json$/.test(entry.name)) continue;
      let providerHome = '';
    try {
    const manifest = readManifest(path.join(root, entry.name));
      if (!manifest || manifest.disabled) continue;
    providerHome = manifest.providerHome;
      if (!path.isAbsolute(manifest.providerHome)
        || entry.name !== `${manifest.provider}-${hash(manifest.providerHome).slice(0, 16)}.json`) throw new Error('Invalid managed Provider Home');
      if (manifest.agentId !== agent.agentId || manifest.bindingFingerprint !== agent.bindingFingerprint) {
        results.push({ provider: manifest.provider, providerHome: manifest.providerHome, status: 'installed', message: '设备绑定已变化，请由所有者重新安装' });
        continue;
      }
      const enabled = agent.providers.some(item => item.provider === manifest.provider && item.providerHome === manifest.providerHome
        && item.enabled && item.bindingFingerprint === agent.bindingFingerprint);
      if (!enabled) continue;
      const env = { ...process.env, ...(manifest.provider === 'codex' ? { CODEX_HOME: manifest.providerHome }
        : manifest.provider === 'traex' ? { TRAE_HOME: manifest.providerHome } : manifest.provider === 'pi' ? { PI_CODING_AGENT_DIR: manifest.providerHome } : { WEACON_CLAUDE_CONFIG_DIR: manifest.providerHome }) };
      const resource = manifest.provider === 'pi' ? agent.resources.piExtensionSource : agent.resources.hookSource;
      const sourcePresent = manifest.provider === 'pi' ? Boolean(manifest.hookFile && fs.existsSync(manifest.hookFile) && hash(fs.readFileSync(manifest.hookFile, 'utf8')) === manifest.hookHash) : hooksPresent(manifest);
      const tools = agent.agentTools === 1 && fs.existsSync(agentToolServerPath)
        ? pluginToolEntry(manifest.provider, manifest.providerHome, home, agentToolServerPath) : undefined;
      const toolPresent = tools ? Boolean(manifest.agentTools && pluginToolsPresent(tools)) : !manifest.agentTools;
      const current = Boolean(resource && hash(resource) === manifest.hookHash && sourcePresent && toolPresent && skillsPresent(manifest, agent.resources.skills));
      if (checkOnly && !current) {
        results.push({ provider: manifest.provider, providerHome: manifest.providerHome, status: 'installed', message: '插件资源或配置未收敛到当前 Agent 版本' });
        continue;
      }
      results.push(...await runPlugin(current ? 'status' : 'install', { provider: [manifest.provider] }, { home, env, broker, lockHeld: true }));
    } catch (error) {
      results.push({ provider: entry.name.replace(/-[a-f0-9]{16}\.json$/, '') as Provider, providerHome, status: 'failed', message: error instanceof Error ? error.message : String(error) });
    }
    }
    return results;
  });
}

async function main(): Promise<void> {
  const action = process.argv[2];
  if (action === 'protocol') { console.log(JSON.stringify({ version: 1, providers: ['claude-code', 'codex', 'traex', 'pi'] })); return; }
  if (!['status', 'install', 'uninstall', 'reconcile', 'inspect-installed'].includes(action)) throw new Error('Invalid plugin operation');
  const selected = process.argv.slice(3);
  const results = action === 'reconcile' || action === 'inspect-installed' ? await reconcile(action === 'inspect-installed')
    : await runPlugin(action as 'install' | 'status' | 'uninstall', { provider: selected }, { boundUninstall: action === 'uninstall' });
  console.log(JSON.stringify(results));
  if (results.some(item => ['failed', 'unsupported', 'offline'].includes(item.status))) process.exitCode = 1;
}
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
