import 'server-only';
import type { WeaconTransaction } from '../rds';
import { desktopTerminalSchemaAvailable } from '../rds/schema';

export class TaskDesktopTerminalOccupiedError extends Error {
  constructor() { super('Task 的桌面终端仍在使用工作区，或尚未确认退出。请退出终端并等待本机 Agent 同步。'); }
}

/** The caller locks the Task rows, fencing new launch consumption. */
export async function desktopWorkspacesIdle(tx: WeaconTransaction, taskIds: string[]): Promise<boolean> {
  if (!taskIds.length) return true;
  const occupied = await tx.queryOne<{ request_id: string }>(
    `SELECT request_id FROM weacon_desktop_terminal_launches
      WHERE task_id IN (${taskIds.map(() => '?').join(',')})
        AND phase IN ('waiting', 'registered') AND terminal_closed_at IS NULL LIMIT 1`, taskIds,
  );
  return !occupied;
}

export async function assertDesktopWorkspacesIdle(tx: WeaconTransaction, taskIds: string[]) {
  if (!taskIds.length || !await desktopTerminalSchemaAvailable(tx)) return;
  if (!await desktopWorkspacesIdle(tx, taskIds)) throw new TaskDesktopTerminalOccupiedError();
}
