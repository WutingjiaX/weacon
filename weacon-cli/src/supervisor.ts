import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { performance } from 'node:perf_hooks';
import { hasStalledHeartbeat, HEARTBEAT_RESTART_COOLDOWN_MS, requestAgentHealth } from './agent-health.js';
import { withCloudIdeEnvironment } from './cloud-ide.js';
import { clearConnectionStatus, readConnectionStatus, type ConnectionStatus } from './connection-status.js';

export function shouldRespawnAgent(status: ConnectionStatus | null): boolean {
  return status?.state !== 'fatal';
}

// Agent turns can briefly saturate a DevBox while compiling or processing a
// large tool result. Keep probing frequently, but require a sustained outage
// before the supervisor interrupts every active turn by restarting the Agent.
export const DEFAULT_AGENT_HEALTH_INTERVAL_MS = 5_000;
export const DEFAULT_AGENT_HEALTH_TIMEOUT_MS = 10_000;
export const DEFAULT_AGENT_HEALTH_FAILURE_THRESHOLD = 6;

export interface SupervisorOptions {
  port?: number;
  weaconUrl?: string;
  /** loopback control URL injected into weacon-agent as WEACON_CLI_CONTROL_URL */
  controlUrl?: string;
  /**
   * Flags weacon-cli doesn't own, forwarded verbatim to `weacon-agent start`
   * (business passthrough — e.g. the platform's `--auth <key>` / `-a <key>`).
   */
  agentArgs?: string[];
  bindingAuth?: string;
  /** report the platform-provided Cloud IDE external endpoint */
  cloudIde?: boolean;
  /** grace period (ms) to wait for graceful SIGTERM shutdown before SIGKILL */
  killTimeoutMs?: number;
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  healthFailureThreshold?: number;
}

/**
 * Owns the long-lived `weacon-agent start` child process. Can (re)start it and
 * restart it gracefully (used after a version upgrade): SIGTERM → wait grace
 * period → SIGKILL if still alive → spawn fresh.
 */
export class Supervisor {
  private child: ChildProcess | null = null;
  private readonly opts: Required<SupervisorOptions>;
  private stopped = false;
  private healthTimer: NodeJS.Timeout | null = null;
  private healthFailures = 0;
  private healthCheckRunning = false;
  private watchdogRestarting = false;
  private lastHeartbeatRestartAt = -Infinity;

  constructor(opts: SupervisorOptions = {}) {
    this.opts = {
      port: opts.port ?? 51888,
      weaconUrl: opts.weaconUrl ?? 'http://localhost:4600',
      controlUrl: opts.controlUrl ?? '',
      agentArgs: opts.agentArgs ?? [],
      bindingAuth: readAuthArg(opts.agentArgs ?? []) ? '' : opts.bindingAuth ?? '',
      cloudIde: opts.cloudIde ?? false,
      killTimeoutMs: opts.killTimeoutMs ?? 10_000,
      healthIntervalMs: opts.healthIntervalMs ?? DEFAULT_AGENT_HEALTH_INTERVAL_MS,
      healthTimeoutMs: opts.healthTimeoutMs ?? DEFAULT_AGENT_HEALTH_TIMEOUT_MS,
      healthFailureThreshold: opts.healthFailureThreshold ?? DEFAULT_AGENT_HEALTH_FAILURE_THRESHOLD,
    };
  }

  start(): void {
    this.stopped = false;
    this.spawnChild();
  }

  /** Set the loopback control URL after its listener has selected a free port. */
  updateControlUrl(controlUrl: string): void {
    if (this.child) throw new Error('cannot change control URL while weacon-agent is running');
    this.opts.controlUrl = controlUrl;
  }

  /** Snapshot the effective connection, including changes made by Update. */
  restartSnapshot(): { agentPid: number | undefined; args: string[]; bindingAuth?: string } {
    return {
      agentPid: this.child?.pid,
      ...(this.opts.bindingAuth ? { bindingAuth: this.opts.bindingAuth } : {}),
      args: [
        '--port', String(this.opts.port), '--weacon-url', this.opts.weaconUrl,
        ...(this.opts.cloudIde ? ['--cloud-ide'] : []),
        '--', ...this.opts.agentArgs,
      ],
    };
  }

  /**
   * Refresh the platform connection used by future agent spawns. This is
   * intentionally memory-only: platform-driven update-agent supplies the
   * authoritative URL + binding key each time.
   */
  updateAgentConnection(weaconUrl: string, auth: string): boolean {
    const nextUrl = weaconUrl.trim().replace(/\/+$/, '');
    const nextAuth = auth.trim();
    if (!/^https?:\/\//i.test(nextUrl) || !nextAuth) {
      throw new Error('invalid weaconUrl/auth for agent restart');
    }

    const currentAuth = this.opts.bindingAuth || readAuthArg(this.opts.agentArgs);
    const changed = this.opts.weaconUrl !== nextUrl || currentAuth !== nextAuth;
    this.opts.weaconUrl = nextUrl;
    if (this.opts.bindingAuth) this.opts.bindingAuth = nextAuth;
    else this.opts.agentArgs = [...withoutAuthArgs(this.opts.agentArgs), '--auth', nextAuth];
    return changed;
  }

  private spawnChild(): void {
    // A prior Agent may have reached `visible`; never let that stale state make
    // a restarted child look connected before its own successful report.
    clearConnectionStatus();
    const args = [
      'start',
      '--port', String(this.opts.port),
      '--weacon-url', this.opts.weaconUrl,
      ...(this.opts.cloudIde ? ['--cloud-ide'] : []),
      // Business passthrough: any flag weacon-cli doesn't own (e.g. --auth <key>).
      ...this.opts.agentArgs,
    ];
    console.log(`[weacon-cli] spawning: weacon-agent ${redactAuthArgs(args).join(' ')}`);
    // Inject the loopback control URL so the agent's `update-agent` action can
    // call back into this supervisor. Empty when running standalone.
    const env = withCloudIdeEnvironment(process.env, this.opts.cloudIde);
    env.WEACON_CLI_SUPERVISED = '1';
    const bindingAuth = this.opts.bindingAuth;
    if (bindingAuth) env.WEACON_AUTH = bindingAuth;
    if (this.opts.controlUrl) env.WEACON_CLI_CONTROL_URL = this.opts.controlUrl;
    // Pipe stderr (in addition to inheriting it) so we can echo the tail back on
    // a failed start — a crash-on-launch would otherwise scroll past / be lost.
    // stdout stays inherited; stderr is teed to the terminal AND captured.
    // `weacon-agent` resolves from the global bin installed by installLatest().
    const child = spawn('weacon-agent', args, {
      stdio: ['inherit', bindingAuth ? 'pipe' : 'inherit', 'pipe'],
      env,
      shell: process.platform === 'win32',
      // On Unix make the agent the leader of its own process group. Graceful
      // restart signals only the agent first so it can terminalize active chat
      // callbacks; the process group is reserved for the timeout fallback.
      detached: process.platform !== 'win32',
    });
    this.child = child;
    this.healthFailures = 0;
    this.startHealthWatchdog();

    // Ring buffer of the most recent stderr so a failed start can report the
    // actual error rather than just an exit code. Tee to our own stderr live.
    const errTail: string[] = [];
    const MAX_TAIL = 50;
    const rememberStderr = (line: string) => {
      errTail.push(line);
      if (errTail.length > MAX_TAIL) errTail.shift();
    };
    if (bindingAuth) {
      // Child output can split a credential across chunks. Redact complete lines
      // before writing them to the supervisor log or keeping a diagnostic tail.
      const redact = (line: string) => line.replaceAll(bindingAuth, '[REDACTED]');
      if (child.stdout) createInterface({ input: child.stdout }).on('line', line => process.stdout.write(redact(line) + '\n'));
      if (child.stderr) createInterface({ input: child.stderr }).on('line', line => {
        const safe = redact(line);
        process.stderr.write(safe + '\n');
        rememberStderr(safe);
      });
    } else {
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        process.stderr.write(chunk);
        for (const line of chunk.split('\n')) rememberStderr(line);
      });
    }

    // Track how long the child stayed up: a near-immediate non-zero exit means
    // `weacon-agent start` failed to launch (bad flags, port in use, missing
    // deps), which we surface loudly with the captured stderr.
    const spawnedAt = Date.now();

    child.on('exit', (code, signal) => {
      this.stopHealthWatchdog();
      this.child = null;
      const upMs = Date.now() - spawnedAt;
      const failedStart = code !== 0 && code !== null && upMs < 5_000;
      if (failedStart) {
        console.error(
          `[weacon-cli] weacon-agent start FAILED (code=${code} signal=${signal}, ` +
            `exited after ${upMs}ms).`,
        );
        const tail = errTail.map((l) => l.replace(/\s+$/, '')).filter(Boolean);
        if (tail.length) {
          console.error('[weacon-cli] --- weacon-agent error output ---');
          for (const line of tail) console.error(`[weacon-agent] ${line}`);
          console.error('[weacon-cli] -----------------------------------');
        } else {
          console.error('[weacon-cli] (weacon-agent produced no stderr output)');
        }
      }
      if (this.stopped) return; // intentional stop/restart handles its own respawn
      // Configuration failures are published by the Agent as terminal state so
      // the foreground `start` command can fail with the actionable message.
      // Do not erase that state by immediately spawning another child.
      if (!shouldRespawnAgent(readConnectionStatus())) {
        console.error('[weacon-cli] weacon-agent reported a fatal startup error; automatic respawn disabled');
        return;
      }
      console.warn(`[weacon-cli] weacon-agent exited unexpectedly (code=${code} signal=${signal}); respawning in 3s`);
      setTimeout(() => {
        if (!this.stopped) this.spawnChild();
      }, 3_000);
    });
    child.on('error', (err) => {
      console.error('[weacon-cli] failed to spawn weacon-agent:', err instanceof Error ? err.message : err);
    });
  }

  /** Gracefully stop the current child (SIGTERM, then SIGKILL after timeout). */
  stop(): Promise<void> {
    this.stopped = true;
    this.stopHealthWatchdog();
    const child = this.child;
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const signalTree = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch { /* already gone */ }
      };
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          console.warn('[weacon-cli] weacon-agent did not exit in time; sending SIGKILL');
          signalTree('SIGKILL');
        }
      }, this.opts.killTimeoutMs);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  /** Graceful restart: stop current child, then spawn a fresh one. */
  async restart(): Promise<void> {
    console.log('[weacon-cli] restarting weacon-agent …');
    await this.stop();
    this.stopped = false;
    this.spawnChild();
  }

  private startHealthWatchdog(): void {
    this.stopHealthWatchdog();
    this.healthTimer = setInterval(() => void this.checkHealth(), this.opts.healthIntervalMs);
  }

  private stopHealthWatchdog(): void {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = null;
  }

  private async checkHealth(): Promise<void> {
    if (this.stopped || this.healthCheckRunning || this.watchdogRestarting || !this.child) return;
    const child = this.child;
    this.healthCheckRunning = true;
    try {
      const health = await requestAgentHealth(this.opts.port, this.opts.healthTimeoutMs);
      // A probe belongs to one child only. Updates/stops may replace that child
      // while response headers or the body are still in flight.
      if (this.stopped || this.child !== child) return;
      if (health.agentPid !== undefined && health.agentPid !== child.pid) return;
      this.healthFailures = 0;
      if (hasStalledHeartbeat(health, child.pid) &&
          performance.now() - this.lastHeartbeatRestartAt >= HEARTBEAT_RESTART_COOLDOWN_MS) {
        this.lastHeartbeatRestartAt = performance.now();
        await this.restartFromWatchdog('agent heartbeat scheduler has stalled despite local recovery');
      }
    } catch (error) {
      if (this.stopped || this.child !== child) return;
      this.healthFailures += 1;
      console.warn(`[weacon-cli] agent health check failed (${this.healthFailures}/${this.opts.healthFailureThreshold}): ${error instanceof Error ? error.message : error}`);
      if (this.healthFailures >= this.opts.healthFailureThreshold) {
        await this.restartFromWatchdog('agent HTTP loop is unresponsive');
      }
    } finally {
      this.healthCheckRunning = false;
    }
  }

  private async restartFromWatchdog(reason: string): Promise<void> {
    this.watchdogRestarting = true;
    console.error(`[weacon-cli] ${reason}; restarting it`);
    try { await this.restart(); } finally { this.watchdogRestarting = false; this.healthFailures = 0; }
  }
}

export function readAuthArg(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--auth' || arg === '-a') return args[i + 1] ?? null;
    if (arg.startsWith('--auth=')) return arg.slice('--auth='.length);
    if (arg.startsWith('-a=')) return arg.slice('-a='.length);
  }
  return null;
}

function withoutAuthArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--auth' || arg === '-a') {
      i += 1;
      continue;
    }
    if (arg.startsWith('--auth=') || arg.startsWith('-a=')) continue;
    out.push(arg);
  }
  return out;
}

function redactAuthArgs(args: string[]): string[] {
  const out = [...args];
  for (let i = 0; i < out.length; i++) {
    if (out[i] === '--auth' || out[i] === '-a') {
      if (i + 1 < out.length) out[i + 1] = '[REDACTED]';
    } else if (out[i].startsWith('--auth=')) {
      out[i] = '--auth=[REDACTED]';
    } else if (out[i].startsWith('-a=')) {
      out[i] = '-a=[REDACTED]';
    }
  }
  return out;
}
