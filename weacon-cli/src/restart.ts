import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureWeaconHome, logFilePath } from './singleton.js';

export interface RestartPlan {
  actionId: string;
  daemonPid: number;
  agentPid?: number;
  cliEntry: string;
  args: string[];
  bindingAuth?: string;
  updateCodex?: boolean;
}

export interface RestartReceipt {
  actionId: string;
  status: 'preparing' | 'restarting' | 'done' | 'failed';
  fromDaemonPid: number;
  workerPid?: number;
  toDaemonPid?: number;
  codexVersion?: string;
  codexNotInstalled?: true;
  error?: string;
}

export function readRestartReceipt(actionId: string): RestartReceipt | null {
  try { return JSON.parse(fs.readFileSync(restartReceiptPath(actionId), 'utf8')) as RestartReceipt; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function writeRestartReceipt(receipt: RestartReceipt): void {
  const file = restartReceiptPath(receipt.actionId);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(receipt), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function alive(pid: number | undefined): boolean {
  if (!pid || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/** A manual reconnect can retire an abandoned receipt after both old owners
 * exited. Re-read after the liveness check to preserve a worker's final write. */
export function restartStatus(actionId: string, currentAgentPid: number | undefined, requesterPid: unknown) {
  let receipt = readRestartReceipt(actionId);
  if (receipt && !['done', 'failed'].includes(receipt.status)
    && receipt.fromDaemonPid !== process.pid && !alive(receipt.fromDaemonPid) && !alive(receipt.workerPid)) {
    receipt = readRestartReceipt(actionId);
    if (receipt && !['done', 'failed'].includes(receipt.status)) {
      receipt = { ...receipt, status: 'failed', error: 'previous restart worker exited before completion' };
      writeRestartReceipt(receipt);
    }
  }
  return receipt ? {
    ...receipt,
    current: receipt.status === 'done' && receipt.fromDaemonPid !== process.pid
      && receipt.toDaemonPid === process.pid && typeof currentAgentPid === 'number'
      && currentAgentPid > 0 && requesterPid === currentAgentPid,
  } : null;
}

export function restartReceiptPath(actionId: string): string {
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(actionId)) throw new Error('invalid restart actionId');
  const dir = path.join(ensureWeaconHome(), 'restarts');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${actionId}.json`);
}

/** Hand credentials over IPC; the worker must be ready before we acknowledge. */
export async function prepareRestart(plan: RestartPlan): Promise<{
  commit: () => Promise<void>; cancel: () => void; duplicate?: boolean;
  finished?: Promise<{ ok: boolean; error?: string }>;
}> {
  const receipt = restartReceiptPath(plan.actionId);
  try {
    fs.writeFileSync(receipt, JSON.stringify({ actionId: plan.actionId, status: 'preparing', fromDaemonPid: plan.daemonPid }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    // A reverse action whose result was lost can be replayed after the NEW CLI
    // starts. Its persistent receipt prevents a second restart of the stack.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { commit: async () => {}, cancel: () => {}, duplicate: true };
    throw error;
  }
  let worker: ChildProcess | undefined;
  let cancelled = false;
  let finished: Promise<{ ok: boolean; error?: string }> | undefined;
  try {
    const log = fs.openSync(logFilePath(), 'a', 0o600);
    try {
      worker = fork(fileURLToPath(new URL('./restart-worker.js', import.meta.url)), [], {
        detached: true, cwd: ensureWeaconHome(), stdio: ['ignore', log, log, 'ipc'], execArgv: [],
      });
    } finally { fs.closeSync(log); }
    const child = worker;
    writeRestartReceipt({ actionId: plan.actionId, status: 'preparing', fromDaemonPid: plan.daemonPid, workerPid: child.pid });
    finished = new Promise((resolve) => child.once('exit', (code, signal) => {
      let ok = false;
      const error = `restart worker exited (code=${code}, signal=${signal ?? 'none'})`;
      try {
        const saved = readRestartReceipt(plan.actionId);
        ok = code === 0 && saved?.status === 'done';
        if (!ok && !cancelled && saved?.status !== 'failed') writeRestartReceipt({ actionId: plan.actionId, fromDaemonPid: plan.daemonPid, status: 'failed', error });
      } catch (failure) {
        console.error('[weacon-cli] could not save worker outcome:', failure instanceof Error ? failure.message : String(failure));
      }
      resolve({ ok, ...(ok ? {} : { error }) });
    }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('restart worker did not become ready')), 5_000);
      const fail = (error: Error) => { clearTimeout(timer); reject(error); };
      child.once('error', fail);
      child.once('exit', () => fail(new Error('restart worker exited before handoff')));
      child.once('message', (message) => {
        clearTimeout(timer);
        if ((message as { ready?: boolean })?.ready) resolve();
        else reject(new Error('invalid restart worker response'));
      });
      child.send(plan, (error) => { if (error) fail(error); });
    });
  } catch (error) {
    cancelled = true;
    worker?.kill();
    fs.rmSync(receipt, { force: true });
    throw error;
  }
  const child = worker;
  return {
    finished,
    commit: () => new Promise<void>((resolve, reject) => {
      child.send({ commit: true }, (error) => {
        if (error) { reject(error); return; }
        if (child.connected) child.disconnect();
        child.unref();
        resolve();
      });
    }),
    cancel: () => { cancelled = true; child.kill(); fs.rmSync(receipt, { force: true }); },
  };
}
