#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { Command, InvalidArgumentError } from 'commander';
import { isIPv4 } from 'node:net';
import { withCloudIdeEnvironment } from './cloud-ide.js';
import { installCliLatest } from './npm.js';
import { Supervisor } from './supervisor.js';
import { AgentUpdater } from './updater.js';
import {
  acquireSingletonLock,
  readLivePid,
  logFilePath,
  ensureWeaconHome,
} from './singleton.js';
import { startControlServer, DEFAULT_CONTROL_PORT } from './control.js';
import { promptAuth } from './prompt-auth.js';
import { runSetup } from './setup.js';
import { clearConnectionStatus, readConnectionStatus } from './connection-status.js';
import { agentVersionArgs, prepareStartupAgent } from './startup-agent.js';
import { forwardAgentCommand, isAgentCommand, registerAgentCommands } from './agent-command.js';
import { prepareRestart } from './restart.js';

const DEFAULT_PORT = 51888;
const DEFAULT_WEACON_URL = 'http://127.0.0.1:4600/weacon';

/** Hidden subcommand the launcher spawns to run the resident daemon body. */
const DAEMON_COMMAND = '__daemon';

/**
 * This CLI's own version, read from the package.json shipped alongside the built
 * code. We read the file at runtime (rather than `import`ing it) so the same
 * lookup works whether we're running from `dist/` (published) or `src/` (dev):
 * package.json sits one level up from the module in both layouts.
 */
function readCliVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.join(here, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

const program = new Command();
program
  .name('weacon-cli')
  .description('Weacon supervisor: keep @weacon/weacon-agent installed, running, and up to date')
  // Required so subcommands can use passThroughOptions (see withStartOptions):
  // everything after the first unknown token is captured verbatim, not parsed.
  .enablePositionalOptions(true)
  // No default command: an unrecognized invocation (e.g. `weacon-cli xx`) is a
  // usage error, but we want it to land the user on the help text rather than a
  // bare one-line error, so print full help after the error message.
  .showHelpAfterError();

registerAgentCommands(program);

interface StartOpts {
  port: string;
  weaconUrl: string;
  controlPort: string;
  agentVersion?: string;
  promptAuth?: boolean;
  cloudIde?: boolean;
  advertiseIp?: string;
  ws?: boolean;
}

function redactStartupLine(line: string): string {
  return line.replace(/((?:--auth|-a)\s+)\S+/g, '$1***');
}

function printStartupLine(line: string): void {
  if (line.includes('[weacon-cli]') || line.includes('[weacon-agent]')) {
    console.log(redactStartupLine(line));
  }
}

/**
 * Follow daemon output while polling the Agent's machine-readable connection
 * state. The report endpoint upserts the device before publishing `visible`.
 */
async function waitUntilPlatformVisible(logPath: string, startOffset: number): Promise<void> {
  let offset = startOffset;
  let pending = '';
  const decoder = new StringDecoder('utf8');
  let lastActivityAt = Date.now();
  const waitingStartedAt = Date.now();

  while (true) {
    let chunk = '';
    try {
      const size = fs.statSync(logPath).size;
      if (size < offset) {
        offset = 0;
        pending = '';
      }
      if (size > offset) {
        const length = size - offset;
        const buffer = Buffer.alloc(length);
        const fd = fs.openSync(logPath, 'r');
        let bytesRead = 0;
        try {
          while (bytesRead < length) {
            const count = fs.readSync(fd, buffer, bytesRead, length - bytesRead, offset + bytesRead);
            if (count === 0) break;
            bytesRead += count;
          }
        } finally {
          fs.closeSync(fd);
        }
        offset += bytesRead;
        chunk = decoder.write(buffer.subarray(0, bytesRead));
      }
    } catch {
      // The daemon may not have created/flushed the log yet.
    }

    if (chunk) {
      lastActivityAt = Date.now();
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        printStartupLine(line);
      }
    }

    const status = readConnectionStatus();
    if (status?.state === 'visible') return;
    if (status?.state === 'fatal') {
      throw new Error(status.message ?? 'Platform rejected the DevBox registration');
    }
    if (readLivePid() === null) {
      if (pending) printStartupLine(pending);
      throw new Error('supervisor exited before the DevBox became visible on Weacon');
    }
    if (Date.now() - lastActivityAt >= 10_000) {
      const elapsedSeconds = Math.round((Date.now() - waitingStartedAt) / 1_000);
      console.log(`[weacon-cli] still waiting for Platform visibility (${elapsedSeconds}s); connection retries continue…`);
      lastActivityAt = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * Shared option set for `start` (launcher) and `__daemon` (resident body).
 *
 * weacon-cli is a thin supervisor shell: it only owns a handful of
 * infrastructure flags (port / weacon-url / control-port). Every
 * OTHER `-x` / `--xxx` token — e.g. the platform's `--auth <key>` / `-a <key>`
 * — is NOT declared here; passThroughOptions + allowUnknownOption capture them
 * (with their values) into the variadic `[agentArgs...]`, which the supervisor
 * forwards verbatim to `weacon-agent start`. So new weacon-agent business flags
 * need no change here, and users don't need a `--` separator.
 *
 * ⚠️ Ordering: because passthrough starts at the FIRST unknown token, weacon-cli's
 * own flags must come before any agent flags, e.g.
 *   weacon-cli start -b <url> --auth <key>
 * (`--auth <key>` before `-b` would swallow `-b` into the agent args.)
 */
const withStartOptions = (cmd: Command): Command =>
  cmd
    .option('-p, --port <port>', 'preferred port for weacon-agent', String(process.env.WEACON_AGENT_PORT ?? DEFAULT_PORT))
    .option('-b, --weacon-url <url>', 'Weacon platform base URL', process.env.WEACON_URL ?? DEFAULT_WEACON_URL)
    .option(
      '--control-port <port>',
      'preferred loopback control port for agent→cli signalling',
      String(process.env.WEACON_CLI_CONTROL_PORT ?? DEFAULT_CONTROL_PORT),
    )
    .option(
      '--agent-version <version>',
      'optional exact weacon-agent version selected by Platform (x.x.x); otherwise use the installed weacon-agent',
    )
    .option('--advertise-ip <ip>', 'override the IPv4 address reported to Platform', (ip: string) => {
      if (!isIPv4(ip) || ip === '0.0.0.0' || Number(ip.split('.')[0]) >= 224) {
        throw new InvalidArgumentError('must be a unicast IPv4 address');
      }
      return ip;
    })
    .option('--cloud-ide', 'report the Cloud IDE externally mapped IP and port')
    .option('--ws', 'use the isolated outbound WebSocket transport')
    // Forward any flag weacon-cli doesn't own straight through to weacon-agent.
    .allowUnknownOption(true)
    .passThroughOptions(true)
    .argument('[agentArgs...]', 'flags weacon-cli does not own, forwarded verbatim to `weacon-agent start`');

// `start`: launcher. Detach the resident daemon into the background so the
// terminal returns immediately, then exit. The daemon (the `__daemon`
// subcommand below) is what actually owns the machine-wide singleton lock, the
// weacon-agent child, the explicit updater, and the control server.
//
// Only an explicit `weacon-cli start` enters this flow. It is deliberately NOT
// the default command: bare `weacon-cli` and any unrecognized invocation fall
// through to the help output (see the tail of this file), so we never spin up a
// supervisor from a typo'd or empty command.
withStartOptions(
  program
    .command('start')
    .option('--prompt-auth', 'read a device key from the terminal without echoing it')
    .description('start the background supervisor and wait until the DevBox is visible on Platform'),
).action(async (agentArgs: string[], opts: StartOpts) => {
  // An existing daemon may still be connecting. Reuse its structured state and
  // preserve the same "success means visible" contract instead of returning 0.
  const existing = readLivePid();
  if (existing !== null) {
    console.log(`[weacon-cli] already running on this machine (pid=${existing}).`);
    console.log('[weacon-cli] waiting for Platform visibility…');
    try {
      const existingLogPath = logFilePath();
      let existingLogOffset = 0;
      try { existingLogOffset = fs.statSync(existingLogPath).size; } catch { /* wait for log creation */ }
      await waitUntilPlatformVisible(existingLogPath, existingLogOffset);
      const activeTransport = readConnectionStatus()?.transport;
      const requestedTransport = opts.ws || agentArgs.includes('--ws')
        ? 'reverse-ws'
        : agentArgs.includes('--local-device') ? 'reverse-sse' : 'direct-http';
      if ((requestedTransport === 'reverse-ws' || activeTransport === 'reverse-ws') && activeTransport !== requestedTransport) {
        throw new Error(`supervisor is already running with ${activeTransport ?? 'an unknown transport'}; run weacon-cli stop before switching to ${requestedTransport}`);
      }
    } catch (err) {
      console.error(`[weacon-cli] start failed: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
    console.log('[weacon-cli] start success: DevBox is visible on Weacon.');
    process.exit(0);
  }

  if (opts.promptAuth) process.env.WEACON_AUTH = await promptAuth();
  ensureWeaconHome();
  const logPath = logFilePath();
  // Append so successive daemons share one rolling log. The detached child keeps
  // this fd open for its stdout+stderr after we exit.
  const out = fs.openSync(logPath, 'a');
  // Remember where the log ends now so that, if startup fails fast, we can print
  // only the NEW output the daemon just wrote (not the whole rolling history).
  const logStartOffset = (() => {
    try { return fs.statSync(logPath).size; } catch { return 0; }
  })();

  // Re-invoke this same CLI with the hidden daemon subcommand, detached from the
  // terminal (own session, stdio → log file), then unref so the launcher can
  // exit without waiting on it. Passthrough agent flags are appended after `--`
  // so the daemon's own parser doesn't try to consume them — it forwards them on.
  const entry = fileURLToPath(import.meta.url);
  const args = [
    entry,
    DAEMON_COMMAND,
    '--port', opts.port,
    '--weacon-url', opts.weaconUrl,
    '--control-port', opts.controlPort,
    ...agentVersionArgs(opts.agentVersion),
    ...(opts.cloudIde ? ['--cloud-ide'] : []),
    ...(opts.ws ? ['--ws'] : []),
    ...(opts.advertiseIp ? ['--advertise-ip', opts.advertiseIp] : []),
    ...(agentArgs.length ? ['--', ...agentArgs] : []),
  ];
  const child = spawn(process.execPath, args, {
    detached: true,
    cwd: ensureWeaconHome(),
    stdio: ['ignore', out, out],
    env: withCloudIdeEnvironment(process.env, Boolean(opts.cloudIde)),
  });
  child.unref();

  console.log(`[weacon-cli] supervisor started in background (pid=${child.pid}).`);
  console.log(`[weacon-cli] logs: ${logPath}`);
  console.log('[weacon-cli] stop it with: weacon-cli stop');
  console.log('[weacon-cli] connecting DevBox to Weacon; waiting for Platform visibility…');

  // The daemon (and the weacon-agent it launches) runs detached, so its stderr
  // goes to the log file, not this terminal. Briefly wait until it owns the
  // singleton, then follow its startup stages through the first successful
  // Platform report instead of returning while the DevBox is still invisible.
  await new Promise((r) => setTimeout(r, 2_000));
  if (readLivePid() === null) {
    console.error('[weacon-cli] supervisor failed to start. Recent output:');
    try {
      const buf = fs.readFileSync(logPath, 'utf8');
      const fresh = buf.slice(logStartOffset).trimEnd();
      const lines = (fresh || buf).split('\n').slice(-40);
      for (const line of lines) console.error(`  ${line}`);
    } catch (err) {
      console.error(`  (could not read log ${logPath}: ${err instanceof Error ? err.message : err})`);
    }
    console.error(`[weacon-cli] full log: ${logPath}`);
    process.exit(1);
  }

  try {
    await waitUntilPlatformVisible(logPath, logStartOffset);
  } catch (err) {
    console.error(`[weacon-cli] start failed: ${err instanceof Error ? err.message : err}`);
    console.error(`[weacon-cli] full log: ${logPath}`);
    process.exit(1);
  }
  console.log('[weacon-cli] start success: DevBox is visible on Weacon.');
  process.exit(0);
});

// `__daemon` (hidden): the resident body. Runs in the detached background
// process spawned by `start`. This process holds the singleton pidfile.
withStartOptions(program.command(DAEMON_COMMAND, { hidden: true })).action(async (agentArgs: string[], opts: StartOpts) => {
  // A supervisor outlives the shell/Task directory from which it was started.
  process.chdir(ensureWeaconHome());
  const port = Number(opts.port);
  const weaconUrl = opts.weaconUrl;
  const controlPort = Number(opts.controlPort);

  // 0. Enforce the per-machine singleton: only one daemon may own the
  //    weacon-agent child + control port. Back off if another is live.
  const lock = acquireSingletonLock();
  if (!lock.acquired) {
    console.log(`[weacon-cli] already running on this machine (pid=${lock.existingPid}); exiting.`);
    process.exit(0);
  }
  clearConnectionStatus();

  // Limit environment credentials to the resident supervisor and its Agent.
  // Tool probes and npm lifecycle scripts run without the binding credential.
  const bindingAuth = process.env.WEACON_AUTH;
  delete process.env.WEACON_AUTH;

  // 1. Converge only when Platform supplied an exact target. Without one,
  //    launch the weacon-agent already available on this machine's PATH.
  const startupAgent = await prepareStartupAgent(opts.agentVersion);
  if (startupAgent === 'installed') {
    console.log('[weacon-cli] no Agent target supplied; using the installed weacon-agent.');
  }

  // 2. Construct the supervisor/updater, then bind the loopback control
  //    server BEFORE launching the agent. The listener may fall back from the
  //    preferred port, and the agent must receive the actual URL.
  const supervisor = new Supervisor({
    port,
    weaconUrl,
    agentArgs: [...(opts.ws ? ['--ws'] : []), ...(opts.advertiseIp ? ['--advertise-ip', opts.advertiseIp] : []), ...agentArgs],
    cloudIde: opts.cloudIde,
    bindingAuth,
  });
  const updater = new AgentUpdater(supervisor);
  const control = await startControlServer(updater, supervisor, controlPort, async (actionId, updateCodex) => {
    const snapshot = supervisor.restartSnapshot();
    const handoff = await prepareRestart({
      actionId, daemonPid: process.pid, agentPid: snapshot.agentPid, updateCodex,
      cliEntry: fileURLToPath(import.meta.url),
      bindingAuth: snapshot.bindingAuth,
      args: ['--control-port', String(controlPort), ...snapshot.args],
    });
    return {
      duplicate: handoff.duplicate,
      finished: handoff.finished,
      commit: handoff.commit,
      cancel: handoff.cancel,
    };
  });
  supervisor.updateControlUrl(`http://127.0.0.1:${control.port}`);

  // 3. Launch weacon-agent only after its actual control URL is known, then
  //    keep serving explicit platform/manual update requests.
  supervisor.start();

  // 4. The daemon stays resident; on signal, stop the child first. `stop` sends
  //    SIGTERM to this process, which triggers the graceful shutdown here.
  const shutdown = async (sig: string) => {
    console.log(`[weacon-cli] received ${sig}, stopping weacon-agent…`);
    await control.close();
    await supervisor.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  console.log(`[weacon-cli] daemon running (pid=${process.pid}).`);
});

// Stop the background daemon: SIGTERM (graceful — it stops weacon-agent first),
// escalating to SIGKILL after `timeoutMs` if it lingers. Returns true if a
// daemon was found and stopped, false if none was running.
async function stopDaemon(timeoutMs: number): Promise<boolean> {
  const pid = readLivePid();
  if (pid === null) return false;

  console.log(`[weacon-cli] stopping supervisor (pid=${pid})…`);
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false; // already gone
    throw err;
  }

  const deadline = Date.now() + timeoutMs;
  const alive = () => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  while (alive() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (alive()) {
    console.warn('[weacon-cli] daemon did not exit in time; sending SIGKILL');
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  return true;
}

// `stop`: kill the background daemon started by `start`. SIGTERM for a graceful
// shutdown (it stops weacon-agent first), escalating to SIGKILL if it lingers.
program
  .command('stop')
  .description('stop the background weacon supervisor started by `start`')
  .option('--timeout <ms>', 'grace period before SIGKILL', '12000')
  .action(async (opts: { timeout: string }) => {
    const stopped = await stopDaemon(Number(opts.timeout));
    console.log(stopped ? '[weacon-cli] stopped.' : '[weacon-cli] not running on this machine.');
    process.exit(0);
  });

// `update`: update only the globally-installed weacon-cli package. The resident
// supervisor keeps running its already-loaded code until the next normal
// restart. In particular, this command must not require Agent startup options,
// stop the daemon, or install/restart weacon-agent.
program
  .command('update')
  .description('update weacon-cli itself to the latest published version')
  .action(async () => {
    await installCliLatest();
    console.log('[weacon-cli] update complete; the running supervisor was left unchanged.');
    process.exit(0);
  });

program
  .command('setup')
  .description('check prerequisites or explicitly install an optional tool')
  .option('--lark-cli', 'install Lark CLI')
  .option('--coding-agent <name>', 'install a provider (claude-code, codex, pi, dsh)')
  .option('--dsh', 'install DeepSeek Harness in an isolated runtime')
  .action(runSetup);

async function printVersionAndCheck(): Promise<void> {
  console.log('weacon-cli ' + readCliVersion());
}

program
  .command('version')
  .description('print the local weacon-cli version')
  .action(async () => {
    await printVersionAndCheck();
    process.exit(0);
  });

// `-v` / `--version` are flags, not commands, so commander would otherwise error
// on them (we don't register .version()). Intercept them before parse and route
// to the same version+check flow.
if (isAgentCommand(process.argv[2])) {
  // Forward before Commander or the supervisor's version flags can consume args.
  void forwardAgentCommand(process.argv.slice(2)).catch((error) => {
    console.error('[weacon-cli] ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
} else if (['-v', '--version'].some((f) => process.argv.slice(2).includes(f))) {
  void printVersionAndCheck().then(() => process.exit(0));
} else if (process.argv.slice(2).length === 0) {
  // With no default command, a bare `weacon-cli` parses to no action. Surface the
  // help text instead of exiting silently, so it behaves like `weacon-cli -h`.
  program.outputHelp();
  process.exit(0);
} else {
  program.parseAsync(process.argv).catch((err) => {
    console.error('[weacon-cli] fatal:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
