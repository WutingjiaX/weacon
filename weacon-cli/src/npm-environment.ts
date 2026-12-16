import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { npmPythonEnvironment } from './python-environment.js';
import { ensureWeaconHome } from './singleton.js';

const execFileAsync = promisify(execFile);

export interface NativeDependencyHealth {
  ok: boolean;
  detail: string;
}

interface AgentNativeEnvironmentOptions {
  agentPackage: string;
  registry: string;
  targetVersion: string;
}

export interface AgentNativeEnvironmentDependencies {
  checkNativeDependencies: (agentPackage: string) => Promise<NativeDependencyHealth>;
  runNpm: (npmArgs: string[], description: string) => Promise<void>;
}

function isRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

/** Model `mkdir -p`: a missing path is writable when its nearest existing parent is. */
function isPathWritable(dir: string): boolean {
  let current = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(current)) {
      try {
        fs.accessSync(current, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function isWritableNpmPrefix(prefix: string): boolean {
  return (
    isPathWritable(path.join(prefix, 'lib', 'node_modules')) &&
    isPathWritable(path.join(prefix, 'bin'))
  );
}

async function resolveGlobalPrefix(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('npm', ['config', 'get', 'prefix'], {
      timeout: 30_000,
      cwd: ensureWeaconHome(),
    });
    const configured = stdout.trim();
    if (configured) return configured;
  } catch {
    // Sandboxes can reject the npm probe although the current NVM tree is writable.
  }

  const nodePrefix = path.dirname(path.dirname(process.execPath));
  return isWritableNpmPrefix(nodePrefix) ? nodePrefix : null;
}

/** Avoid sudo for user-owned NVM prefixes, including no_new_privs containers. */
export async function resolveNpmInvocation(
  npmArgs: string[],
): Promise<{ bin: string; argv: string[] }> {
  const direct = { bin: 'npm', argv: npmArgs };
  const privatePrefix = process.env.WEACON_CLI_PRIVATE_PREFIX;
  if (privatePrefix) {
    if (!path.isAbsolute(privatePrefix) || await resolveGlobalPrefix() !== privatePrefix || !isWritableNpmPrefix(privatePrefix)) {
      throw new Error('Weacon private npm prefix is unavailable');
    }
    return direct;
  }
  if (process.platform === 'win32' || isRoot()) return direct;

  const prefix = await resolveGlobalPrefix();
  if (prefix && isWritableNpmPrefix(prefix)) return direct;
  return { bin: 'sudo', argv: ['npm', ...npmArgs] };
}

export function runNpmCommand(npmArgs: string[], description: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // The launcher directory can be a removed Task/worktree or an npm package
    // replaced by an upgrade. Never pass that inherited cwd to npm.
    const cwd = ensureWeaconHome();
    void resolveNpmInvocation(npmArgs).then(({ bin, argv }) => {
      console.log(`[weacon-cli] ${description}…`);
      console.log(`[weacon-cli] $ ${[bin, ...argv].join(' ')}`);
      const child = spawn(bin, argv, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        env: npmPythonEnvironment(),
      });
      let output = '';
      const remember = (chunk: Buffer | string) => {
        output = (output + String(chunk)).slice(-16_384);
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        process.stdout.write(chunk);
        remember(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        process.stderr.write(chunk);
        remember(chunk);
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) {
          console.log(`[weacon-cli] ${description} complete.`);
          resolve();
        } else {
          reject(new Error(`npm command exited with code ${code}\n${output}`));
        }
      });
    }, reject);
  });
}

export function nodePtyPolicyArgs(): string[] {
  return ['config', 'set', 'allow-scripts=node-pty', '--location=user'];
}

export function isUnsupportedAllowScriptsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /`allow-scripts` is not a valid npm option/i.test(message) ||
    /unknown (?:option|config).*allow-scripts/i.test(message)
  );
}

export function agentNativeReinstallArgs(
  agentPackage: string,
  targetVersion: string,
  registry: string,
): string[] {
  return [
    'install',
    '-g',
    `${agentPackage}@${targetVersion}`,
    '--registry',
    registry,
    '--ignore-scripts=false',
    '--foreground-scripts',
  ];
}

export async function checkAgentNativeDependencies(
  agentPackage: string,
): Promise<NativeDependencyHealth> {
  try {
    const { stdout } = await execFileAsync('npm', ['root', '-g'], { timeout: 30_000, cwd: ensureWeaconHome() });
    const globalRoot = stdout.trim();
    if (!globalRoot) return { ok: false, detail: '`npm root -g` returned an empty path' };

    const nodePtyRoot = path.join(globalRoot, agentPackage, 'node_modules', 'node-pty');
    await execFileAsync(process.execPath, ['-e', `require(${JSON.stringify(nodePtyRoot)})`], {
      timeout: 30_000,
      cwd: ensureWeaconHome(),
    });
    return { ok: true, detail: `loaded ${nodePtyRoot}` };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: detail.replace(/\s+/g, ' ').trim() };
  }
}

/**
 * Repair the real-world failure where npm blocks node-pty's install script and
 * leaves weacon-agent installed without pty.node.
 */
export async function ensureAgentNativeEnvironment(
  options: AgentNativeEnvironmentOptions,
  dependencies: AgentNativeEnvironmentDependencies = {
    checkNativeDependencies: checkAgentNativeDependencies,
    runNpm: runNpmCommand,
  },
): Promise<boolean> {
  let health = await dependencies.checkNativeDependencies(options.agentPackage);
  if (health.ok) {
    console.log(`[weacon-cli] node-pty health check passed (${health.detail}).`);
    return false;
  }

  console.warn(`[weacon-cli] node-pty health check failed: ${health.detail}`);
  console.warn('[weacon-cli] repairing npm lifecycle policy and reinstalling weacon-agent…');
  try {
    await dependencies.runNpm(nodePtyPolicyArgs(), 'allowing node-pty lifecycle scripts');
  } catch (error) {
    if (!isUnsupportedAllowScriptsError(error)) throw error;
    console.warn(
      '[weacon-cli] this npm version does not support allow-scripts; continuing with lifecycle scripts enabled…',
    );
  }

  let reinstallError: unknown = null;
  try {
    await dependencies.runNpm(
      agentNativeReinstallArgs(
        options.agentPackage,
        options.targetVersion,
        options.registry,
      ),
      `reinstalling ${options.agentPackage}@${options.targetVersion} with native scripts`,
    );
  } catch (error) {
    // node-pty can finish compiling pty.node and fail in a later prepare step.
    // The require probe below is authoritative, not npm's aggregate exit code.
    reinstallError = error;
    console.warn(
      `[weacon-cli] npm reinstall reported an error; verifying node-pty anyway: ${compactError(error)}`,
    );
  }

  health = await dependencies.checkNativeDependencies(options.agentPackage);
  if (!health.ok) {
    throw new Error(
      `weacon-agent native dependency repair failed; node-pty is still unavailable: ${health.detail}` +
      (reinstallError ? `; npm reinstall error: ${compactError(reinstallError)}` : ''),
    );
  }
  console.log(`[weacon-cli] node-pty repair succeeded (${health.detail}).`);
  return true;
}

function compactError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim();
}
