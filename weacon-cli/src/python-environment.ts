import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WEACON_PYTHON_VERSION = '3.12';
export const MINIMUM_NODE_GYP_PYTHON = { major: 3, minor: 8 } as const;

export function weaconPythonPathFile(): string {
  return path.join(os.homedir(), '.weacon', 'python-path');
}

export function parsePythonVersion(value: string): { major: number; minor: number; patch: number } | null {
  const match = value.trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? 0),
  };
}

export function isNodeGypPythonVersion(value: string): boolean {
  const version = parsePythonVersion(value);
  if (!version) return false;
  return (
    version.major > MINIMUM_NODE_GYP_PYTHON.major ||
    (version.major === MINIMUM_NODE_GYP_PYTHON.major &&
      version.minor >= MINIMUM_NODE_GYP_PYTHON.minor)
  );
}

export function isSetupPythonVersion(value: string): boolean {
  const version = parsePythonVersion(value);
  const [targetMajor, targetMinor] = WEACON_PYTHON_VERSION.split('.').map(Number);
  if (!version) return false;
  return (
    version.major > targetMajor ||
    (version.major === targetMajor && version.minor >= targetMinor)
  );
}

export function probePythonVersion(executable: string): string | null {
  try {
    return execFileSync(
      executable,
      ['-c', 'import sys; print(".".join(map(str, sys.version_info[:3])))'],
      { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  } catch {
    return null;
  }
}

export function readWeaconPython(): string | null {
  try {
    const executable = fs.readFileSync(weaconPythonPathFile(), 'utf8').trim();
    if (!path.isAbsolute(executable)) return null;
    const version = probePythonVersion(executable);
    return version && isNodeGypPythonVersion(version) ? executable : null;
  } catch {
    return null;
  }
}

export function writeWeaconPython(executable: string): void {
  if (!path.isAbsolute(executable)) {
    throw new Error(`Python 路径必须是绝对路径: ${executable}`);
  }
  const version = probePythonVersion(executable);
  if (!version || !isNodeGypPythonVersion(version)) {
    throw new Error(`${executable} 不是可用的 Python ${MINIMUM_NODE_GYP_PYTHON.major}.${MINIMUM_NODE_GYP_PYTHON.minor}+`);
  }
  const file = weaconPythonPathFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${executable}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** Apply setup's pinned interpreter to every npm/node-gyp child, even when the
 * caller did not start weacon-cli from an interactive shell that sourced rc. */
export function npmPythonEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const python = readWeaconPython();
  if (!python) return base;
  return {
    ...base,
    PYTHON: python,
    npm_config_python: python,
    NODE_GYP_FORCE_PYTHON: python,
  };
}
