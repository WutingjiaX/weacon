import 'server-only';

import { executeWeacon, queryWeaconRows, queryOneWeaconRow } from '../rds';
import { scheduledTaskTriggerSchemaAvailable } from '../rds/schema';

const AUTOMATIC_TABLE = 'weacon_scheduled_task_runs';
const MANUAL_TABLE = 'weacon_scheduled_task_manual_runs';

function manualSql(sql: string): string {
  return sql.replaceAll(AUTOMATIC_TABLE, MANUAL_TABLE);
}

/** Point lookups retain the old fast path and work before the expansion is applied. */
export async function queryScheduledRun<T extends object>(sql: string, params: unknown[] = []): Promise<T | null> {
  const row = await queryOneWeaconRow<T>(sql, params);
  if (row || !await scheduledTaskTriggerSchemaAvailable()) return row;
  return queryOneWeaconRow<T>(manualSql(sql), params);
}

/** A run/action UUID belongs to one source. Terminal retries remain conditional and idempotent. */
export async function updateScheduledRun(sql: string, params: unknown[] = []) {
  const result = await executeWeacon(sql, params);
  if (result.affectedRows || !await scheduledTaskTriggerSchemaAvailable()) return result;
  return executeWeacon(manualSql(sql), params);
}

/** Recovery must visit both sources even when it changes rows in the first table. */
export async function updateAllScheduledRuns(sql: string): Promise<void> {
  await executeWeacon(sql);
  if (await scheduledTaskTriggerSchemaAvailable()) await executeWeacon(manualSql(sql));
}

/** Source markers and request identities are projected, never added to the legacy table. */
export async function listScheduledRuns<T extends object>(select: string, orderAndLimit: string, params: unknown[] = []): Promise<T[]> {
  const automatic = select.replace('SELECT ', "SELECT 'scheduled' AS trigger_source, NULL AS trigger_request_id, ");
  if (!await scheduledTaskTriggerSchemaAvailable()) return queryWeaconRows<T>(`${automatic} ${orderAndLimit}`, params);
  const manual = manualSql(select).replace('SELECT ', "SELECT 'manual' AS trigger_source, trigger_request_id, ");
  return queryWeaconRows<T>(`${automatic} UNION ALL ${manual} ${orderAndLimit}`, [...params, ...params]);
}
