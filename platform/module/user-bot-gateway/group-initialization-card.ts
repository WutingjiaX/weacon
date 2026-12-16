import 'server-only';

import { queryOneWeaconRow } from '../rds';
import { groupInitializationSchemaAvailable, groupEnvironmentSchemaAvailable } from '../rds/schema';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import { listGroupTemplateOptions } from './group-template-options';
import { groupRetryKind } from './group-initialization-policy';
import { listGroupDevboxOptions, groupInitializationConfig } from './group-initialization-environment';
import type { GroupInitialization } from './group-initialization-store';
import { CHAT_PROVIDERS, providerLabel } from '../tasks/providers';

export async function groupInitializationCardProps(outboxId: number, config: UserBotRuntimeConfig) {
  const available = await groupInitializationSchemaAvailable();
  // A selecting card can retain a default that was later unbound and deleted.
  const row = await queryOneWeaconRow<{
    state: string | null; template_id: number | null; template_label: string | null; task_id: string | null; card_revision: number | string | null;
    worktree_status: string | null; setup_status: string | null; archived_at: unknown;
  }>(
    `SELECT ${available ? 'init.state, template.id AS template_id, init.template_label, init.card_revision' : 'NULL AS state, NULL AS template_id, NULL AS template_label, NULL AS card_revision'}, outbox.target_task_id AS task_id,
            task.worktree_status, task.setup_status, task.archived_at
       FROM weacon_user_bot_outbox outbox
       ${available ? `LEFT JOIN weacon_user_bot_group_initializations init ON init.outbox_id = outbox.id
       LEFT JOIN weacon_requirement_templates template ON template.id = init.template_id` : ''}
       LEFT JOIN weacon_tasks task ON task.task_id = outbox.target_task_id WHERE outbox.id = ?`, [outboxId],
  );
  const selecting = row?.state === 'selecting';
  const templateRequired = !row?.template_id;
  let retryable = row?.state === 'error' && !row.task_id;
  if (row?.task_id && row.worktree_status && row.setup_status && (!row.state || row.state === 'error')) {
    try {
      groupRetryKind({ archived_at: row.archived_at, worktree_status: row.worktree_status, setup_status: row.setup_status });
      retryable = true;
    } catch { /* Archived or active tasks do not offer initialization again. */ }
  }
  const environment = available && await groupEnvironmentSchemaAvailable()
    ? await queryOneWeaconRow<GroupInitialization>('SELECT * FROM weacon_user_bot_group_initializations WHERE outbox_id = ?', [outboxId]) : null;
  const effective = environment ? groupInitializationConfig(config, environment) : config;
  return {
    actionRevision: row?.card_revision == null ? undefined : String(row.card_revision),
    templateLabel: selecting && templateRequired ? undefined : row?.template_label || undefined,
    selection: selecting ? {
      options: templateRequired ? await listGroupTemplateOptions(config) : [],
      templateRequired,
      devboxes: environment && config.scope === 'user' && !effective.worktreeAgentId ? await listGroupDevboxOptions(config) : undefined,
      providers: environment && !effective.worktreeProvider ? CHAT_PROVIDERS.map((id) => ({ id, label: providerLabel(id) })) : undefined,
    } : undefined,
    reselectable: row?.state === 'error' && !row.task_id,
    retryable,
  };
}
