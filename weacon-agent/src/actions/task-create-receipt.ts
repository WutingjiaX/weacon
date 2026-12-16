import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

type SetupEvent = { stage: string; payload: Record<string, unknown> };
interface Receipt {
  state: 'accepted' | 'fenced';
  worktree?: SetupEvent;
  blocking?: SetupEvent;
  terminal?: SetupEvent;
}

export function taskCreateReceiptPath(taskDir: string, actionId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(actionId)) throw new Error('invalid task creation action ID');
  return path.join(taskDir, '.weacon-create-receipts', `${actionId}.json`);
}

function readReceipt(file: string): Receipt | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Receipt; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function writeReceipt(file: string, receipt: Receipt): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

export function admitTaskCreation(file: string): 'new' | Receipt['state'] {
  const receipt = readReceipt(file);
  if (receipt) return receipt.state;
  writeReceipt(file, { state: 'accepted' });
  return 'new';
}

/** Fence a missing attempt before permitting a later generation to retry. */
export function reconcileTaskCreation(file: string, active: boolean) {
  const receipt = readReceipt(file);
  if (receipt?.terminal) return { ...receipt, state: 'terminal' };
  if (active) return { state: 'running', worktree: receipt?.worktree, blocking: receipt?.blocking };
  if (!receipt || receipt.state === 'fenced') {
    if (!receipt) writeReceipt(file, { state: 'fenced' });
    return { state: 'unreceived' };
  }
  return { ...receipt, state: 'interrupted' };
}

export function recordTaskCreationStage(file: string, stage: string, payload: Record<string, unknown>): void {
  const slot = stage === 'worktree-done' ? 'worktree'
    : stage === 'setup-blocking-done' ? 'blocking'
      : ['done', 'failed', 'cancelled'].includes(stage) ? 'terminal' : null;
  if (!slot) return;
  const receipt = readReceipt(file);
  if (receipt?.state !== 'accepted') throw new Error('task creation receipt is unavailable');
  receipt[slot] = { stage, payload: {
    taskCreateReceipt: true,
    branchName: payload.branchName, setupSteps: payload.setupSteps, setupBlocking: payload.setupBlocking,
    setupStatus: payload.setupStatus, blockingCompleted: payload.blockingCompleted,
    ...(typeof payload.error === 'string' ? { error: payload.error.slice(0, 1000) } : {}),
  } };
  writeReceipt(file, receipt);
}
