import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureWeaconHome } from './singleton.js';
import {
  ensureAgentNativeEnvironment,
  runNpmCommand,
} from './npm-environment.js';
const execAsync = promisify(execFile);

export const WEACON_AGENT_PKG = '@weacon/weacon-agent';
export const WEACON_CLI_PKG = '@weacon/weacon-cli';
export const REGISTRY = process.env.WEACON_NPM_REGISTRY?.trim() || '';

function requireRegistry() {
  if (!REGISTRY || process.env.WEACON_SOURCE_AGENT_VERSION) {
    throw new Error('Source install: update the checkout and run pnpm run build:agent. Registry installs require WEACON_NPM_REGISTRY and a packaged CLI.');
  }
  const url = new URL(REGISTRY);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Set WEACON_NPM_REGISTRY to a trusted HTTPS registry without credentials');
  }
}
const STABLE_VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function isStableVersion(value: string): boolean {
  return STABLE_VERSION_PATTERN.test(value);
}

function isNoMatchingVersionError(message: string): boolean {
  return message.includes('No matching version found for');
}

async function cleanNpmCache(reason: string): Promise<void> {
  console.warn(`[weacon-cli] ${reason}; cleaning npm cache and retrying once…`);
  await execAsync('npm', ['cache', 'clean', '--force'], { timeout: 60_000, cwd: ensureWeaconHome() });
}

/** semver compare: returns true if `latest` is strictly newer than `current`. */
export function isNewer(latest: string, current: string): boolean {
  const norm = (v: string) => v.trim().replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const a = norm(latest);
  const b = norm(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

/** Platform target is authoritative: any different installed version must converge to it. */
export function shouldInstallAgentTarget(installed: string | null, target: string): boolean {
  return installed !== target;
}

/** Whether `weacon-agent` is installed globally (probe the package, not the bin). */
export async function getInstalledVersion(): Promise<string | null> {
  try {
    const { stdout } = await execAsync('npm', ['ls', '-g', WEACON_AGENT_PKG, '--depth=0', '--json'], { timeout: 30_000, cwd: ensureWeaconHome() });
    const json = JSON.parse(stdout) as { dependencies?: Record<string, { version?: string }> };
    const v = json.dependencies?.[WEACON_AGENT_PKG]?.version;
    return v ?? null;
  } catch {
    return null;
  }
}

export async function isAgentInstalled(): Promise<boolean> {
  return (await getInstalledVersion()) !== null;
}

/** Query the latest published version of `pkg` on the configured registry. */
export async function getLatestVersionOf(pkg: string): Promise<string | null> {
  requireRegistry();
  try {
    const { stdout } = await execAsync(
      'npm', ['view', pkg, 'version', '--registry', REGISTRY],
      { timeout: 30_000, cwd: ensureWeaconHome() },
    );
    const v = stdout.trim();
    return v || null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!isNoMatchingVersionError(message)) {
      console.warn(`[weacon-cli] getLatestVersionOf(${pkg}) failed:`, message);
      return null;
    }
    try {
      await cleanNpmCache(`npm view ${pkg} reported no matching latest version`);
      const { stdout } = await execAsync(
        'npm', ['view', pkg, 'version', '--registry', REGISTRY],
        { timeout: 30_000, cwd: ensureWeaconHome() },
      );
      const v = stdout.trim();
      return v || null;
    } catch (retryErr) {
      console.warn(
        `[weacon-cli] getLatestVersionOf(${pkg}) failed after npm cache clean:`,
        retryErr instanceof Error ? retryErr.message : retryErr,
      );
      return null;
    }
  }
}

/** Query the latest published version of weacon-agent on the configured registry. */
export async function getLatestVersion(): Promise<string | null> {
  return getLatestVersionOf(WEACON_AGENT_PKG);
}

function runNpmInstallVersion(pkg: string, version: string): Promise<void> {
  requireRegistry();
  if (!isStableVersion(version)) {
    return Promise.reject(new Error(`invalid package version: ${version}`));
  }
  return runNpmCommand(
    ['install', '-g', `${pkg}@${version}`, '--registry', REGISTRY],
    `installing ${pkg}@${version} from ${REGISTRY}`,
  );
}

/**
 * Install (or upgrade to) the latest version of `pkg` globally from the configured
 * registry. Resolves when the install process exits 0.
 *
 * npm-environment chooses direct npm for user-owned NVM/npm prefixes and falls
 * back to sudo only for genuinely non-writable system prefixes.
 */
export async function installPkgVersion(pkg: string, version: string): Promise<void> {
  try {
    await runNpmInstallVersion(pkg, version);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!isNoMatchingVersionError(message)) throw err;
    await cleanNpmCache(`npm install ${pkg}@${version} reported no matching version`);
    await runNpmInstallVersion(pkg, version);
  }
}

/** Legacy registry-latest helper; Agent lifecycle paths use installAgentVersion. */
export function installLatest(): Promise<void> {
  return getLatestVersion().then((version) => {
    if (!version) throw new Error('registry latest version is unavailable');
    return installPkgVersion(WEACON_AGENT_PKG, version);
  });
}

export function installAgentVersion(version: string): Promise<void> {
  return installPkgVersion(WEACON_AGENT_PKG, version);
}

/** Install (or upgrade to) the latest weacon-cli (self) globally. */
export function installCliLatest(): Promise<void> {
  return getLatestVersionOf(WEACON_CLI_PKG).then((version) => {
    if (!version) throw new Error('registry latest weacon-cli version is unavailable');
    return installPkgVersion(WEACON_CLI_PKG, version);
  });
}

/** Install the exact Platform-supplied Agent target; never resolve a release here. */
export async function ensureAgentTargetVersion(
  targetVersion: string,
): Promise<{ from: string | null; to: string | null; updated: boolean }> {
  const target = targetVersion.trim();
  if (!isStableVersion(target)) {
    throw new Error(`invalid Agent target version: ${targetVersion}`);
  }
  const local = process.env.WEACON_SOURCE_AGENT_VERSION;
  if (local === target) return { from: local, to: target, updated: false };
  requireRegistry();
  const installed = await getInstalledVersion();
  let updated = false;
  if (shouldInstallAgentTarget(installed, target)) {
    console.log(
      `[weacon-cli] converging weacon-agent ${installed ?? 'none'} → target ${target}…`,
    );
    await installAgentVersion(target);
    updated = true;
    const actual = await getInstalledVersion();
    if (actual !== target) throw new Error(`installed Agent version mismatch: expected ${target}, got ${actual ?? 'none'}`);
  } else {
    console.log(`[weacon-cli] weacon-agent already at target (${installed}).`);
  }

  console.log('[weacon-cli] checking weacon-agent native dependencies (node-pty)…');
  const repaired = await ensureAgentNativeEnvironment({
    agentPackage: WEACON_AGENT_PKG,
    registry: REGISTRY,
    targetVersion: target,
  });
  updated ||= repaired;

  return { from: installed, to: target, updated };
}
