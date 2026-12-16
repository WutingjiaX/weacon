import fs from 'node:fs';
import path from 'node:path';
import { parseScriptConfig } from './scripts/manager.js';

interface ManagedRepositoryConfig {
  repoName: string;
  scriptConfig: unknown;
  automationConfig: unknown;
  files: Array<{ relativePath: string; content: string; executable: boolean }>;
}

export const MANAGED_SNAPSHOT_MANIFEST = 'snapshot.json';
export const MANAGED_SNAPSHOT_DIRECTORY = 'snapshots';

function managedRelativePath(snapshotRepoRoot: string, relativePath: string): string {
  const normalized = relativePath.replaceAll('\\', '/');
  if (!normalized.startsWith('.weacon/scripts/') && !normalized.startsWith('.weacon/hooks/')) {
    throw new Error(`managed config file must stay inside .weacon/scripts or .weacon/hooks: ${relativePath}`);
  }
  const target = path.resolve(snapshotRepoRoot, normalized);
  const relative = path.relative(snapshotRepoRoot, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`managed config file escapes repository: ${relativePath}`);
  }
  return target;
}

export function applyManagedRepositoryConfigs(
  taskDirectory: string,
  repoNames: string[],
  rawConfigs: unknown,
): string[] {
  if (rawConfigs == null) return [];
  if (!Array.isArray(rawConfigs) || rawConfigs.length > repoNames.length) {
    throw new Error('task-create: managedConfigs must contain at most one config per repository');
  }
  const knownRepos = new Set(repoNames);
  const configuredRepos = new Set<string>();
  const sources: string[] = [];
  const scriptsDirectory = path.join(taskDirectory, 'scripts');
  const snapshotRoot = path.join(scriptsDirectory, MANAGED_SNAPSHOT_DIRECTORY);
  const manifestPath = path.join(scriptsDirectory, MANAGED_SNAPSHOT_MANIFEST);
  if (fs.existsSync(manifestPath)) throw new Error('task-create: managed script snapshot already exists');
  fs.mkdirSync(snapshotRoot, { recursive: true, mode: 0o700 });
  for (const raw of rawConfigs) {
    const config = (raw ?? {}) as Partial<ManagedRepositoryConfig>;
    const repoName = String(config.repoName ?? '').trim();
    if (!knownRepos.has(repoName) || configuredRepos.has(repoName)) {
      throw new Error(`task-create: invalid or duplicate managed config repo: ${repoName}`);
    }
    configuredRepos.add(repoName);
    parseScriptConfig(config.scriptConfig);
    const automation = (config.automationConfig ?? {}) as Record<string, unknown>;
    if (automation.version !== 1 || !Array.isArray(automation.automations)) {
      throw new Error(`task-create: invalid managed automation config for ${repoName}`);
    }
    if (!Array.isArray(config.files) || config.files.length > 50) {
      throw new Error(`task-create: managed config for ${repoName} has too many files`);
    }
    const snapshotRepoRoot = path.join(snapshotRoot, repoName);
    let totalBytes = 0;
    for (const file of config.files) {
      if (!file || typeof file.content !== 'string' || typeof file.relativePath !== 'string') {
        throw new Error(`task-create: invalid managed config file for ${repoName}`);
      }
      const bytes = Buffer.byteLength(file.content, 'utf8');
      totalBytes += bytes;
      if (bytes > 1_000_000 || totalBytes > 5_000_000) {
        throw new Error(`task-create: managed config files for ${repoName} exceed size limit`);
      }
      const target = managedRelativePath(snapshotRepoRoot, file.relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, file.content, { mode: file.executable ? 0o700 : 0o600 });
    }
    const weaconDir = path.join(snapshotRepoRoot, '.weacon');
    fs.mkdirSync(weaconDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(weaconDir, 'script.json'),
      `${JSON.stringify(config.scriptConfig, null, 2)}\n`,
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(weaconDir, 'automations.json'),
      `${JSON.stringify(config.automationConfig, null, 2)}\n`,
      { mode: 0o600 },
    );
    sources.push(`scripts/${MANAGED_SNAPSHOT_DIRECTORY}/${repoName}/.weacon (task snapshot)`);
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify({
    version: 1,
    createdAt: new Date().toISOString(),
    repos: [...configuredRepos],
  }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return sources;
}
