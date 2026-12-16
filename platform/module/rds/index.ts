import 'server-only';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { getPool } from '../db/pool.ts';
import { normalizeSqlParameters } from './sql-values.ts';

const WEACON_TABLES = new Set([
  'weacon_bot_chat_origins',
  'weacon_action_dispatches',
  'weacon_analytics_events',
  'weacon_lark_card_interactions',
  'weacon_lark_user_email_cache',
  'weacon_local_folders',
  'weacon_local_task_bindings',
  'weacon_local_chat_bindings',
  'weacon_desktop_logins',
  'weacon_desktop_terminal_launches',
  'weacon_desktop_device_links',
  'weacon_local_chat_receipts',
  'weacon_local_chat_deliveries',
  'weacon_local_agent_activations',
  'weacon_agent_release_history',
  'weacon_agent_releases',
  'weacon_agents',
  'weacon_agent_notify_requests',
  'weacon_agent_notify_deliveries',
  'weacon_callbacks',
  'weacon_codex_api_settings',
  'weacon_codex_api_compactions',
  'weacon_chat_collaborations',
  'weacon_chat_creation_links',
  'weacon_chat_message_queue',
  'weacon_chat_message_deliveries',
  'weacon_chat_message_attributions',
  'weacon_chat_operation_requests',
  'weacon_chat_resources',
  'weacon_chat_user_references',
  'weacon_chat_user_reference_sessions',
  'weacon_devbox_keys',
  'weacon_devbox_team_shares',
  'weacon_notifications',
  'weacon_notify_form_interactions',
  'weacon_notify_webhook_invocations',
  'weacon_platform_settings',
  // Historical migration tables remain allowlisted so the migration runner can
  // validate and retire them before runtime switches to repository templates.
  'weacon_requirement_sets',
  'weacon_requirement_templates',
  'weacon_repository_templates',
  'weacon_requirements',
  'weacon_meego_user_mappings',
  'weacon_requirement_meego_links',
  'weacon_reverse_actions',
  'weacon_schema_migrations',
  'weacon_scheduler_state',
  'weacon_scheduled_task_runs',
  'weacon_scheduled_task_manual_runs',
  'weacon_scheduled_tasks',
  'weacon_group_bot_completion_outbox',
  'weacon_subagent_notification_outbox',
  'weacon_subagent_runs',
  'weacon_subagent_turns',
  'weacon_task_chats',
  'weacon_task_temporary_chats',
  'weacon_chat_temporary_chats',
  'weacon_task_archive_jobs',
  'weacon_tasks',
  'weacon_workspace_create_requests',
  'weacon_team_members',
  'weacon_orca_connectors',
  'weacon_orca_receivers',
  'weacon_orca_jobs',
  'weacon_team_collaboration_configs',
  'weacon_team_digital_employee_configs',
  'weacon_team_digital_employee_agents',
  'weacon_team_orchestrator_chats',
  'weacon_orchestrator_dispatch_approvals',
  'weacon_team_repositories',
  'weacon_team_scripts',
  'weacon_teams',
  'weacon_user_digital_employees',
  'weacon_digital_employee_principals',
  'weacon_user_settings',
  'weacon_users',
  // Retained while rollback-capable releases still depend on webhook token authentication.
  'weacon_webhook_tokens',
  'weacon_user_settings',
  'weacon_user_agent_configs',
  'weacon_user_agent_config_imports',
  'weacon_team_agent_configs',
  'weacon_agent_configs',
  'weacon_agent_config_devboxes',
  'weacon_agent_devbox_grants',
  'weacon_agent_task_dispatches',
  'weacon_agent_chat_refs',
  'weacon_agent_config_imports',
  'weacon_agent_config_legacy_ids',
  'weacon_agent_config_requests',
  'weacon_agent_config_changes',
  'weacon_user_bots',
  'weacon_user_bot_connections',
  'weacon_user_bot_devboxes',
  'weacon_user_bot_conversations',
  'weacon_user_bot_messages',
  'weacon_user_bot_topic_inbox',
  'weacon_user_bot_outbox',
  'weacon_user_bot_turn_controls',
  'weacon_user_bot_logs',
  'weacon_user_bot_worktree_welcome_invocations',
  'weacon_user_bot_worktree_welcome_cooldowns',
  'weacon_webhook_logs',
  'weacon_user_bot_group_worktrees',
  'weacon_user_bot_group_initializations',
  'weacon_ws_actions',
  'weacon_ws_connections',
  'weacon_ws_events',
]);

type LocalSqlValue = string | number | bigint | boolean | Date | null | Blob | Buffer | Uint8Array | LocalSqlValue[] | { [key: string]: LocalSqlValue };

function localSqlValues(values: Record<string, unknown> | unknown[]): LocalSqlValue[] | Record<string, LocalSqlValue> {
  return normalizeSqlParameters(values) as LocalSqlValue[] | Record<string, LocalSqlValue>;
}

export interface WeaconExecuteResult {
  insertId: number;
  affectedRows: number;
}

export interface WeaconTransaction {
  query<T extends object>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T extends object>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<WeaconExecuteResult>;
}

function referencedTables(sql: string): string[] {
  const tables: string[] = [];
  const pattern = /\b(?:from|join|into)\s+`?([A-Za-z0-9_]+)`?/gi;
  for (const match of sql.matchAll(pattern)) tables.push(match[1].toLowerCase());
  const leadingUpdate = sql.match(/^\s*update\s+`?([A-Za-z0-9_]+)`?/i);
  if (leadingUpdate) tables.push(leadingUpdate[1].toLowerCase());
  return tables;
}

function assertWeaconSql(sql: string, kind: 'read' | 'write'): void {
  const normalized = sql.trimStart();
  if (kind === 'read' && !/^select\b/i.test(normalized)) {
    throw new Error('Weacon read API only accepts SELECT statements');
  }
  if (kind === 'write' && !/^(?:insert|update|delete)\b/i.test(normalized)) {
    throw new Error('Weacon write API only accepts INSERT, UPDATE or DELETE statements');
  }
  const tables = referencedTables(sql);
  if (tables.length === 0 || tables.some((table) => !WEACON_TABLES.has(table))) {
    throw new Error(`Weacon SQL references a non-allowlisted table: ${tables.join(', ') || '(none)'}`);
  }
}

export async function queryWeaconRows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  assertWeaconSql(sql, 'read');
  const [rows] = await getPool().execute<RowDataPacket[]>(sql, localSqlValues(params));
  return rows as T[];
}

export async function queryOneWeaconRow<T extends object>(sql: string, params: unknown[] = []): Promise<T | null> {
  const rows = await queryWeaconRows<T>(sql, params);
  return rows[0] ?? null;
}

export async function executeWeacon(sql: string, params: unknown[] = []): Promise<WeaconExecuteResult> {
  assertWeaconSql(sql, 'write');
  const [result] = await getPool().execute<ResultSetHeader>(sql, localSqlValues(params));
  return { insertId: result.insertId, affectedRows: result.affectedRows };
}

export async function withWeaconTransaction<T>(
  fn: (transaction: WeaconTransaction) => Promise<T>,
  options: { isolationLevel?: 'READ COMMITTED' } = {},
): Promise<T> {
  const connection = await getPool().getConnection();
  try {
    if (options.isolationLevel === 'READ COMMITTED') {
      await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    }
    await connection.beginTransaction();
    const api = localTransaction(connection);
    const result = await fn(api);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function localTransaction(connection: PoolConnection): WeaconTransaction {
  return {
    async query<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
      assertWeaconSql(sql, 'read');
      const [rows] = await connection.execute<RowDataPacket[]>(sql, localSqlValues(params));
      return rows as T[];
    },
    async queryOne<T extends object>(sql: string, params: unknown[] = []): Promise<T | null> {
      const rows = await this.query<T>(sql, params);
      return rows[0] ?? null;
    },
    async execute(sql: string, params: unknown[] = []): Promise<WeaconExecuteResult> {
      assertWeaconSql(sql, 'write');
      const [result] = await connection.execute<ResultSetHeader>(sql, localSqlValues(params));
      return { insertId: result.insertId, affectedRows: result.affectedRows };
    },
  };
}

export { ping as pingWeaconRds, closePool as closeRdsClient } from '../db/pool.ts';
