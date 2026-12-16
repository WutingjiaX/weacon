import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { weaconHome } from '../identity.js';
import { activatePrewarmedPiDependencies, legacyPiHome, piHomeForSession } from './provider-homes.js';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export function configuredWeaconModel(taskId: string): string | undefined {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(piHomeForSession(taskId), 'models.json'), 'utf8')) as Record<string, unknown>;
    const models = record(record(config.providers).weacon).models;
    if (!Array.isArray(models)) return undefined;
    const model = models.map(record).find((candidate) => typeof candidate.id === 'string' && candidate.id.trim());
    return typeof model?.id === 'string' ? model.id.trim() : undefined;
  } catch {
    return undefined;
  }
}

const PREWARM_TIMEOUT_MS = 90_000;
const LOCK_POLL_MS = 100;
const FORCE_KILL_DELAY_MS = 2_000;
const MARKER_VERSION = 1;
const execFileAsync = promisify(execFile);

interface PiPrewarmLockRecord {
  token: string;
  ownerPid: number;
  childPid?: number;
  createdAt: string;
}

interface PiPrewarmMarker {
  version: number;
  fingerprint: string;
  completedAt: string;
}

interface PiPrewarmLock {
  attachChild: (child: ChildProcess) => void;
  release: () => void;
}

const prewarmByHome = new Map<string, { settings: string; pending: Promise<void> }>();
const activePrewarmChildren = new Set<ChildProcess>();

function runtimeRoot(): string {
  return path.join(weaconHome(), 'runtime', 'pi');
}

function lockPath(): string {
  return path.join(runtimeRoot(), 'prewarm.lock');
}

function markerPath(agentHome: string): string {
  return path.join(agentHome, '.weacon-prewarm.json');
}

function processExists(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function readLock(): PiPrewarmLockRecord | undefined {
  return readJson<PiPrewarmLockRecord>(lockPath());
}

function ownsLock(token: string): boolean {
  return readLock()?.token === token;
}

function writeLock(record: PiPrewarmLockRecord): void {
  const target = lockPath();
  const temporary = `${target}.${record.token}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, target);
}

function removeStaleLock(): boolean {
  const record = readLock();
  if (record && (processExists(record.ownerPid) || processExists(record.childPid))) return false;
  try { fs.rmSync(lockPath(), { force: true }); } catch { return false; }
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquirePrewarmLock(waitMs: number): Promise<PiPrewarmLock> {
  fs.mkdirSync(runtimeRoot(), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  const token = crypto.randomUUID();
  let record: PiPrewarmLockRecord = { token, ownerPid: process.pid, createdAt: new Date().toISOString() };
  for (;;) {
    try {
      fs.writeFileSync(lockPath(), JSON.stringify(record), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (removeStaleLock()) continue;
      if (Date.now() >= deadline) throw new Error('Pi global dependency prewarm lock timed out');
      await delay(LOCK_POLL_MS);
    }
  }
  return {
    attachChild(child) {
      if (!child.pid) return;
      record = { ...record, childPid: child.pid };
      if (ownsLock(token)) writeLock(record);
    },
    release() {
      if (!ownsLock(token)) return;
      try { fs.rmSync(lockPath(), { force: true }); } catch { /* best effort */ }
    },
  };
}

export function terminatePiProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch { /* fall through to the direct child */ }
  }
  try { child.kill(signal); } catch { /* already exited */ }
}

export function stopPiProcessTree(child: ChildProcess): void {
  terminatePiProcessTree(child);
  const forceKill = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) terminatePiProcessTree(child, 'SIGKILL');
  }, FORCE_KILL_DELAY_MS);
  forceKill.unref();
}

async function piVersion(agentHome: string): Promise<string> {
  try {
    const result = await execFileAsync('pi', ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentHome },
    });
    const version = result.stdout.trim();
    if (!version) throw new Error('Pi returned an empty version');
    return version;
  } catch (error) {
    throw new Error(`cannot determine Pi version: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function prewarmFingerprint(agentHome: string): Promise<string> {
  return crypto.createHash('sha256').update(`${await piVersion(agentHome)}\0${settingsSnapshot(agentHome)}`).digest('hex');
}

function settingsSnapshot(agentHome: string): string {
  try { return fs.readFileSync(path.join(agentHome, 'settings.json'), 'utf8'); } catch { return ''; }
}

function configuredNpmPackages(agentHome: string): string[] {
  const settings = readJson<{ packages?: unknown }>(path.join(agentHome, 'settings.json'));
  if (!Array.isArray(settings?.packages)) return [];
  return settings.packages.flatMap((entry) => {
    const source = typeof entry === 'string'
      ? entry
      : entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).source === 'string'
        ? String((entry as Record<string, unknown>).source)
        : '';
    if (!source.startsWith('npm:')) return [];
    const match = source.slice('npm:'.length).trim().match(/^(@?[^@]+(?:\/[^@]+)?)(?:@.+)?$/);
    return match?.[1] ? [match[1]] : [];
  });
}

function markerMatches(agentHome: string, fingerprint: string): boolean {
  const marker = readJson<Partial<PiPrewarmMarker>>(markerPath(agentHome));
  if (marker?.version !== MARKER_VERSION || marker.fingerprint !== fingerprint) return false;
  return configuredNpmPackages(agentHome).every((name) => (
    fs.existsSync(path.join(agentHome, 'npm', 'node_modules', ...name.split('/'), 'package.json'))
  ));
}

function writeMarker(agentHome: string, fingerprint: string): void {
  fs.mkdirSync(agentHome, { recursive: true, mode: 0o700 });
  const target = markerPath(agentHome);
  const temporary = `${target}.${process.pid}-${crypto.randomUUID()}.tmp`;
  const marker: PiPrewarmMarker = { version: MARKER_VERSION, fingerprint, completedAt: new Date().toISOString() };
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(marker)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
  }
}

function runPiPrewarm(agentHome: string, lock: PiPrewarmLock, timeoutMs = PREWARM_TIMEOUT_MS): Promise<void> {
  const cwd = path.join(runtimeRoot(), 'cwd');
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    const child = spawn('pi', ['--mode', 'rpc', '--no-approve', '--no-session', '--no-tools', '--no-context-files'], {
      cwd,
      detached: process.platform !== 'win32',
      env: { ...process.env, PI_CODING_AGENT_DIR: agentHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    activePrewarmChildren.add(child);
    lock.attachChild(child);
    let buffer = '';
    let stderr = '';
    let responseReceived = false;
    let failure: Error | undefined;
    let forceKill: NodeJS.Timeout | undefined;
    const stop = () => {
      terminatePiProcessTree(child);
      forceKill = setTimeout(() => terminatePiProcessTree(child, 'SIGKILL'), FORCE_KILL_DELAY_MS);
      forceKill.unref();
    };
    const timeout = setTimeout(() => {
      failure = new Error(`Pi global dependency prewarm timed out after ${timeoutMs / 1000}s`);
      stop();
    }, timeoutMs);
    timeout.unref();
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        try {
          const response = JSON.parse(line) as Record<string, unknown>;
          if (response.type !== 'response' || response.id !== 'weacon-prewarm') continue;
          responseReceived = response.success === true;
          if (!responseReceived) failure = new Error(typeof response.error === 'string' ? response.error : 'Pi prewarm state probe failed');
          stop();
        } catch { /* ignore non-protocol output */ }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8_000); });
    child.once('spawn', () => child.stdin?.write(`${JSON.stringify({ id: 'weacon-prewarm', type: 'get_state' })}\n`));
    child.once('error', (error) => { failure = error; });
    child.once('close', (code) => {
      activePrewarmChildren.delete(child);
      clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      if (responseReceived && !failure) resolve();
      else reject(failure ?? new Error(stderr.trim() || `Pi prewarm exited with code ${code}`));
    });
  });
}

async function prewarmGlobalPi(agentHome: string): Promise<void> {
  const deadline = Date.now() + PREWARM_TIMEOUT_MS;
  const fingerprint = await prewarmFingerprint(agentHome);
  if (markerMatches(agentHome, fingerprint)) return;
  const lock = await acquirePrewarmLock(Math.max(1, deadline - Date.now()));
  try {
    if (markerMatches(agentHome, fingerprint)) return;
    await runPiPrewarm(agentHome, lock, Math.max(1, deadline - Date.now()));
    writeMarker(agentHome, fingerprint);
  } finally {
    lock.release();
  }
}

export async function prewarmPiRuntime(): Promise<void> {
  const agentHome = legacyPiHome();
  for (;;) {
    const settings = settingsSnapshot(agentHome);
    let state = prewarmByHome.get(agentHome);
    if (!state) {
      const pending = prewarmGlobalPi(agentHome).catch((error) => {
        if (prewarmByHome.get(agentHome)?.pending === pending) prewarmByHome.delete(agentHome);
        throw error;
      });
      state = { settings, pending };
      prewarmByHome.set(agentHome, state);
    }
    await state.pending;
    if (settingsSnapshot(agentHome) === state.settings) return;
    if (prewarmByHome.get(agentHome) === state) prewarmByHome.delete(agentHome);
  }
}

/** Ensure Pi's global packages are initialized exactly once, then expose that
 * completed store to this task. Other provider homes never call this path. */
export async function ensurePiRuntimeReady(taskId: string): Promise<string> {
  await prewarmPiRuntime();
  return activatePrewarmedPiDependencies(taskId);
}

/** Test-only reset for isolated HOME/PATH fixtures. */
export function resetPiRuntimePrewarmForTests(): void {
  prewarmByHome.clear();
}

export async function shutdownPiRuntimePrewarm(): Promise<void> {
  prewarmByHome.clear();
  const children = [...activePrewarmChildren];
  if (children.length === 0) return;
  for (const child of children) stopPiProcessTree(child);
  await Promise.all(children.map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('close', () => resolve());
  })));
}
