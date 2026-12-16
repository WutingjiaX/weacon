import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { RestartPlan, RestartReceipt } from './restart.js';
import { writeRestartReceipt } from './restart.js';
import { readLivePid } from './singleton.js';
import { ensureCodexAppServer } from './codex-update.js';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < deadline) await delay(100);
  return !alive(pid);
}

export async function executeRestart(plan: RestartPlan): Promise<Pick<RestartReceipt, 'toDaemonPid' | 'codexVersion' | 'codexNotInstalled'>> {
  // Give the action response time to traverse HTTP/SSE/WS before stopping it.
  await delay(1_500);
  if (readLivePid() !== plan.daemonPid) throw new Error('supervisor changed before restart; refusing to stop another process');
  const codex = plan.updateCodex ? await ensureCodexAppServer() : undefined;
  if (readLivePid() !== plan.daemonPid) throw new Error('supervisor changed during restart preparation');
  process.kill(plan.daemonPid, 'SIGTERM');
  if (!await waitForExit(plan.daemonPid, 20_000)) {
    process.kill(plan.daemonPid, 'SIGKILL');
    if (!await waitForExit(plan.daemonPid, 5_000)) throw new Error('old supervisor did not exit');
  }
  // A killed supervisor must never leave its Agent owning the old listener.
  if (plan.agentPid && alive(plan.agentPid) && !await waitForExit(plan.agentPid, 2_000)) {
    try {
      process.kill(process.platform === 'win32' ? plan.agentPid : -plan.agentPid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    if (!await waitForExit(plan.agentPid, 5_000)) throw new Error('old Agent did not exit');
  }
  if (readLivePid() !== null) throw new Error('another supervisor started during restart');
  // Deliberately omit the historic --agent-version: Restart uses the installed
  // Agent, including a version installed by an earlier Platform Update.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [plan.cliEntry, 'start', ...plan.args], {
      // start tails the daemon log to stdout. Sending stdout back to that same
      // log would recursively replay it forever during a network outage.
      stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...(plan.bindingAuth ? { WEACON_AUTH: plan.bindingAuth } : {}) },
    });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`restart launcher exited (${code})`)));
  });
  const nextPid = readLivePid();
  if (!nextPid || nextPid === plan.daemonPid) throw new Error('a new supervisor did not become visible');
  return { toDaemonPid: nextPid, ...codex };
}

// The worker owns its session and survives termination of both old processes.
if (process.send) {
  let plan: RestartPlan | undefined;
  let committed = false;
  const expiry = setTimeout(() => process.exit(1), 15_000);
  process.on('message', (message: RestartPlan | { commit: boolean }) => {
    if ('actionId' in message && !plan) {
      plan = message;
      process.send?.({ ready: true });
    } else if ('commit' in message && message.commit && plan && !committed) {
      committed = true;
      clearTimeout(expiry);
      const identity = { actionId: plan.actionId, fromDaemonPid: plan.daemonPid, workerPid: process.pid };
      writeRestartReceipt({ ...identity, status: 'restarting' });
      void executeRestart(plan).then((result) => {
        writeRestartReceipt({ ...identity, status: 'done', ...result }); process.exit(0);
      }, (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const safe = plan?.bindingAuth ? message.replaceAll(plan.bindingAuth, '[REDACTED]') : message;
        writeRestartReceipt({ ...identity, status: 'failed', error: safe });
        console.error('[weacon-cli] restart failed:', safe);
        process.exit(1);
      });
    }
  });
  process.on('disconnect', () => { if (!committed) process.exit(1); });
}
