import fs from 'node:fs';
import path from 'node:path';
import { ensureWeaconHome } from './singleton.js';

export const UPDATE_ACTION_ID = /^[a-zA-Z0-9-]{1,64}$/;

interface UpdateResult {
  updated: boolean;
  from: string | null;
  to: string | null;
  targetVersion: string | null;
  connectionChanged: boolean;
  restartRequired: boolean;
  sourceInstanceId?: string;
  codexVersion?: string;
  codexNotInstalled?: true;
}

export type UpdateOutcome = ({ ok: true } & UpdateResult) | { ok: false; error: string };
export type UpdateReceipt = { actionId: string; targetVersion: string; outcome: UpdateOutcome };

function receiptPath(actionId: string): string {
  if (!UPDATE_ACTION_ID.test(actionId)) throw new Error('invalid update actionId');
  return path.join(ensureWeaconHome(), 'updates', `${actionId}.json`);
}

export function readUpdateReceipt(actionId: string): UpdateReceipt | null {
  try { return JSON.parse(fs.readFileSync(receiptPath(actionId), 'utf8')) as UpdateReceipt; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function writeUpdateReceipt(receipt: UpdateReceipt): void {
  const file = receiptPath(receipt.actionId);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporary, JSON.stringify(receipt), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
