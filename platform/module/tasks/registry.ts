import 'server-only';
import {
  executeWeacon as execute,
  queryWeaconRows as query,
  queryOneWeaconRow as queryOne,
  withWeaconTransaction,
  type WeaconTransaction,
} from '../rds';
import {
  ensureAgentRuntimeSchema,
  ensureAgentRuntimeSnapshotSchema,
  ensureReliabilitySchema,
  ensureTaskRequirementSchema,
  isTaskCreateRetrySchemaReady,
  localChatsSchemaAvailable,
  temporaryChatSchemaAvailable,
  chatTemporarySchemaAvailable,
} from '../rds/schema';
import type { ChatStatus } from './chat-status';
import { createSessionStateStore } from './session-state-store.mjs';
import type { TaskChatTreeFields, TaskChatTreeLink } from './task-chat-tree';

// Weacon Platform — tasks 数据访问层
// ===========================================================================
// 任务模块的读写侧，仿 module/agents/registry.ts 的风格：raw parameterized SQL、
// 全部按 owner_sso_id 归属隔离、LIMIT 内联整型（mysql2 execute 不接受绑定 LIMIT）。
//
// 两张表：
//   tasks       一个 task（归属某 devbox agent），repos 是 JSON [{name,branch}]，
//               status 跟随 task-create 终态 callback：creating → ready|failed。
//   task_chats  task 下的一次 provider 对话；session_id 是 Claude session id
//               或 Codex thread id。新 Agent 从 DevBox 原生 JSONL 回放，实时增量走
//               内存 SSE；旧 Agent 在滚动升级期间临时使用 callbacks 兜底。
// ===========================================================================

export interface TaskRepoSpec {
  name: string;
  branch: string;
  targetPath?: string;
}

export interface TaskRow {
  id: number;
  task_id: string;
  owner_sso_id: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_avatar: string | null;
  requirement_id: number | null;
  requirement_name?: string | null;
  requirement_team_id: number | null;
  requirement_team_name: string | null;
  requirement_deleted_at?: string | null;
  agent_id: string;
  name: string;
  description: string | null;
  feature_id: string | null;
  workspace_kind: 'task' | 'feature' | 'local';
  branch_name: string | null;
  repos: TaskRepoSpec[]; // mysql2 parses JSON columns into JS values
  status: string; // creating | ready | failed
  worktree_status: 'creating' | 'ready' | 'failed' | 'unmanaged';
  setup_status: 'pending' | 'running' | 'blocking_succeeded' | 'succeeded' | 'warning' | 'failed' | 'skipped';
  setup_blocking: number | boolean;
  setup_error: string | null;
  task_create_action_id?: string | null;
  archived_at: string | null;
  archive_job_id?: string | null;
  pinned_at: string | null;
  archived_worktree_commits: ArchivedWorktreeCommit[] | null;
  created_at: string;
  updated_at: string;
}

export interface TaskChatRow {
  id: number;
  chat_id: string;
  task_id: string;
  owner_sso_id: string;
  session_id: string | null;
  allow_shared_continue?: number | boolean;
  provider: ChatProvider;
  chat_kind: 'task-chat' | 'feature-chat' | 'local-chat' | 'temporary-chat' | 'agent-chat';
  status: ChatStatus | null;
  settings_json: ChatSettings | null;
  title: string | null;
  title_source: 'initial_query' | 'ai_generated' | 'manual' | 'explicit';
  title_generation_status: 'idle' | 'pending' | 'succeeded' | 'failed';
  title_generation_action_id: string | null;
  title_generated_at: string | null;
  parent_chat_id: string | null;
  pinned_at: string | null;
  last_user_message_at: string | null;
  running?: number | boolean;
  run_state?: 'idle' | 'running' | 'stale';
  created_at: string;
  updated_at: string;
  collaboration_role?: 'initiator' | 'recipient' | null;
  collaboration_prompt?: string | null;
  collaborator_sso_id?: string | null;
  collaborator_email?: string | null;
  collaborator_avatar?: string | null;
  inquiry_source_sso_id?: string | null;
  inquiry_source_name?: string | null;
  inquiry_source_email?: string | null;
  inquiry_source_avatar?: string | null;
  owner_name?: string | null;
  owner_email?: string | null;
  owner_avatar?: string | null;
  session_task_id?: string;
  session_agent_id?: string;
  session_task_name?: string;
  session_repos?: TaskRepoSpec[];
  requirement_name?: string;
}

export type { ChatProvider } from './providers';
import { providerAction, type ChatProvider } from './providers';

export interface ChatSettings {
  /** Server-owned Stop fence; Composer snapshots cannot resume result injection. */
  subagentInjectionPauseId?: string;
  subagentInjectionResumeRequests?: Record<string, string>;
  /** Server-owned deletion fence for session reference preparation. */
  userReferencesDeleting?: boolean;
  userReferenceDeletionAttempts?: string[];
  /** Last dispatched permission, used by asynchronous child/result turns. */
  subagentFullAccess?: boolean;
  subagentPermissionAt?: string;
  subagentDispatchActionId?: string;
  model?: string;
  modelProviderId?: string;
  codexApi?: import('../codex-api/types').ApiBinding;
  /** Server-owned source fence established before the first dispatch attempt. */
  codexSourceLocked?: boolean;
  codexApiSummary?: string;
  effort?: string;
  collaborationMode?: 'default' | 'plan';
  /** Server-owned fence for native DSH Plan callbacks. */
  dshPlanRevision?: string;
  claudePermissionMode?: 'fullAccess' | 'acceptEdits' | 'auto' | 'manual' | 'plan';
  claudePreviousPermissionMode?: 'fullAccess' | 'acceptEdits' | 'auto' | 'manual';
  cwdRepo?: string;
  cwdPath?: string;
  featureInitialization?: {
    status: 'initializing' | 'ready' | 'failed';
    total: number;
    completed: number;
    sessions: Array<{ userName: string; sessionName: string; path: string }>;
    error?: string;
  };
}

export interface CreateTaskInput {
  taskId: string;
  ownerSsoId: string;
  agentId: string;
  name: string;
  description?: string;
  featureId?: string;
  repos: TaskRepoSpec[];
  requirementId?: number;
  workspaceKind?: 'task' | 'feature';
  taskCreateActionId?: string;
}

/** Insert a task row in the initial `creating` status. */
export async function createTask(input: CreateTaskInput, transaction?: WeaconTransaction): Promise<void> {
  if (!transaction) await ensureTaskRequirementSchema();
  const write = transaction ? transaction.execute.bind(transaction) : execute;
  if (!(await isTaskCreateRetrySchemaReady(transaction))) {
    await write(
      `INSERT INTO weacon_tasks
         (task_id, owner_sso_id, requirement_id, agent_id, name, description, feature_id, workspace_kind, repos, status,
          worktree_status, setup_status, setup_blocking)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'creating', 'creating', 'pending', 0)`,
      [
        input.taskId,
        input.ownerSsoId,
        input.requirementId ?? null,
        input.agentId,
        input.name,
        input.description ?? null,
        input.featureId ?? null,
        input.workspaceKind ?? 'task',
        JSON.stringify(input.repos),
      ],
    );
    return;
  }
  await write(
    `INSERT INTO weacon_tasks
       (task_id, owner_sso_id, requirement_id, agent_id, name, description, feature_id, workspace_kind, repos, status,
        worktree_status, setup_status, setup_blocking, task_create_action_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'creating', 'creating', 'pending', 0, ?)`,
    [
      input.taskId,
      input.ownerSsoId,
      input.requirementId ?? null,
      input.agentId,
      input.name,
      input.description ?? null,
      input.featureId ?? null,
      input.workspaceKind ?? 'task',
      JSON.stringify(input.repos),
      input.taskCreateActionId ?? null,
    ],
  );
}

/** Active or archived tasks owned by a user, newest first. */
export async function listTasks(
  ssoId: string,
  agentId?: string | readonly string[],
  archived = false,
  includeAllAgentOwners = false,
): Promise<TaskRow[]> {
  const agentIds = typeof agentId === 'string' ? (agentId ? [agentId] : undefined) : agentId;
  if (agentIds?.length === 0) return [];
  await ensureTaskRequirementSchema();
  const archivedClause = archived ? 'task.archived_at IS NOT NULL' : 'task.archived_at IS NULL';
  const selectWithRequirementTeam = `SELECT task.*,
          task_owner.name AS owner_name,
          task_owner.email AS owner_email,
          task_owner.avatar AS owner_avatar,
          requirement.name AS requirement_name,
          requirement.team_id AS requirement_team_id,
          requirement_team.name AS requirement_team_name,
          requirement.deleted_at AS requirement_deleted_at
        FROM weacon_tasks task
        LEFT JOIN weacon_users task_owner ON task_owner.sso_id = task.owner_sso_id
        LEFT JOIN weacon_requirements requirement ON requirement.id = task.requirement_id
        LEFT JOIN weacon_teams requirement_team ON requirement_team.id = requirement.team_id`;
  if (agentIds) {
    const agentClause = agentIds.length === 1 ? 'task.agent_id = ?'
      : `task.agent_id IN (${agentIds.map(() => '?').join(',')})`;
    return query<TaskRow>(
      `${selectWithRequirementTeam}
        WHERE ${includeAllAgentOwners ? agentClause : `task.owner_sso_id = ? AND ${agentClause}`}
          AND task.workspace_kind = 'task' AND ${archivedClause}
        ORDER BY (task.pinned_at IS NOT NULL) DESC, task.pinned_at DESC, task.created_at DESC, task.id DESC`,
      includeAllAgentOwners ? [...agentIds] : [ssoId, ...agentIds],
    );
  }
  return query<TaskRow>(
    `${selectWithRequirementTeam}
      WHERE task.owner_sso_id = ? AND task.workspace_kind = 'task' AND ${archivedClause}
      ORDER BY (task.pinned_at IS NOT NULL) DESC, task.pinned_at DESC, task.created_at DESC, task.id DESC`,
    [ssoId],
  );
}

/** One task, scoped to its owner (returns null if not found or not owned). */
export async function getTask(ssoId: string, taskId: string): Promise<TaskRow | null> {
  await ensureTaskRequirementSchema();
  return queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ?', [taskId, ssoId]);
}

/** Resolve the workspace of an owned chat; this does not grant Task management authority. */
export async function getTaskForChatOwner(ssoId: string, taskId: string): Promise<TaskRow | null> {
  await ensureTaskRequirementSchema();
  return queryOne<TaskRow>(
    `SELECT task.* FROM weacon_tasks task
      WHERE task.task_id = ? AND EXISTS (
        SELECT 1 FROM weacon_task_chats chat
         WHERE chat.task_id = task.task_id AND chat.owner_sso_id = ?
      ) LIMIT 1`,
    [taskId, ssoId],
  );
}

/** Rename a task, scoped to its owner. */
export async function updateTaskName(ssoId: string, taskId: string, name: string): Promise<boolean> {
  const res = await execute('UPDATE weacon_tasks SET name = ? WHERE task_id = ? AND owner_sso_id = ?', [
    name,
    taskId,
    ssoId,
  ]);
  return res.affectedRows > 0;
}

/** Pin or unpin a task, scoped to its owner. */
export async function setTaskPinned(ssoId: string, taskId: string, pinned: boolean): Promise<boolean> {
  const res = await execute(
    'UPDATE weacon_tasks SET pinned_at = ? WHERE task_id = ? AND owner_sso_id = ?',
    [pinned ? new Date() : null, taskId, ssoId],
  );
  return res.affectedRows > 0;
}

/** Rebind a task to another requirement, scoped to its owner. */
export async function updateTaskRequirement(
  ssoId: string,
  taskId: string,
  requirementId: number | null,
): Promise<boolean> {
  return withWeaconTransaction(async (tx) => {
    const res = await tx.execute(
      'UPDATE weacon_tasks SET requirement_id = ? WHERE task_id = ? AND owner_sso_id = ?',
      [requirementId, taskId, ssoId],
    );
    if (res.affectedRows > 0) {
      const { scheduleUserSessionReferenceCleanup } = await import('./user-session-reference-store');
      await scheduleUserSessionReferenceCleanup({ targetTaskId: taskId, sourceTaskId: taskId }, tx);
    }
    return res.affectedRows > 0;
  });
}

/** Irreversibly archive an owner-scoped task with its final worktree HEADs. */
export interface ArchivedWorktreeCommit {
  name: string;
  targetPath: string;
  commit: string;
}

export async function archiveTaskWithCommits(
  ssoId: string,
  taskId: string,
  commits: ArchivedWorktreeCommit[] | null = null,
): Promise<boolean> {
  const res = await execute(
    `UPDATE weacon_tasks
        SET archived_at = CURRENT_TIMESTAMP(3), archived_worktree_commits = ?
      WHERE task_id = ? AND owner_sso_id = ?`,
    [JSON.stringify(commits ?? []), taskId, ssoId],
  );
  return res.affectedRows > 0;
}

/**
 * Commit a repository after the agent has created its worktree. When a task
 * changes from one repository to many, keep existing chats on the unified
 * worktree-root cwd contract. Historical chats may still store cwdRepo; new
 * chats encode the repository directly in cwdPath.
 */
export async function appendTaskRepo(taskId: string, repo: TaskRepoSpec): Promise<void> {
  await withWeaconTransaction(async (transaction) => {
    const task = await transaction.queryOne<TaskRow>(
      'SELECT * FROM weacon_tasks WHERE task_id = ? FOR UPDATE',
      [taskId],
    );
    // A task may be deleted while a durable callback is in flight. Treat that
    // as terminal; duplicate callbacks and already-associated repos are no-ops.
    if (!task || task.repos.some((item) => item.name === repo.name)) return;
    if (task.repos.length === 1) {
      const originalRepoPath = String(task.repos[0].targetPath ?? task.repos[0].name)
        .replaceAll('\\', '/')
        .replace(/^\.\//, '')
        .replace(/\/$/, '');
      await transaction.execute(
        `UPDATE weacon_task_chats
            SET settings_json = JSON_SET(
              JSON_REMOVE(COALESCE(settings_json, JSON_OBJECT()), '$.cwdRepo'),
              '$.cwdPath', CASE
                WHEN COALESCE(JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.cwdPath')), '.') = '.' THEN ?
                WHEN JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.cwdPath')) = ?
                  OR LEFT(
                    JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.cwdPath')),
                    CHAR_LENGTH(?) + 1
                  ) = CONCAT(?, '/')
                  THEN JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.cwdPath'))
                ELSE CONCAT(?, '/', JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.cwdPath')))
              END
            )
          WHERE task_id = ?
            AND JSON_EXTRACT(COALESCE(settings_json, JSON_OBJECT()), '$.cwdRepo') IS NULL`,
        [originalRepoPath, originalRepoPath, originalRepoPath, originalRepoPath, originalRepoPath, taskId],
      );
    }
    await transaction.execute(
      `UPDATE weacon_tasks
          SET repos = JSON_ARRAY_APPEND(repos, '$', CAST(? AS JSON)), updated_at = CURRENT_TIMESTAMP
        WHERE task_id = ?
          AND JSON_SEARCH(repos, 'one', ?, NULL, '$[*].name') IS NULL`,
      [JSON.stringify(repo), taskId, repo.name],
    );
  });
}

export interface ViewerTask extends TaskRow {
  viewer_access: 'owner' | 'observer';
}

/**
 * Any authenticated user may resolve a task when opening a chat deep link.
 * Mutating callers must continue to use getTask(), which remains owner-scoped.
 */
export async function getTaskForViewer(ssoId: string, taskId: string): Promise<ViewerTask | null> {
  await ensureTaskRequirementSchema();
  return queryOne<ViewerTask>(
    `SELECT t.*,
            CASE WHEN t.owner_sso_id = ? THEN 'owner' ELSE 'observer' END AS viewer_access
       FROM weacon_tasks t
      WHERE t.task_id = ?
      LIMIT 1`,
    [ssoId, taskId],
  );
}

/** Update a task's status (and optionally the resolved branch name). Owner-scoped. */
export async function updateTaskStatus(
  taskId: string,
  status: string,
  branchName?: string | null,
): Promise<void> {
  if (status === 'failed') {
    await execute(
      `UPDATE weacon_tasks
          SET status = 'failed', worktree_status = 'failed', setup_status = 'skipped',
              branch_name = COALESCE(?, branch_name)
        WHERE task_id = ?`,
      [branchName ?? null, taskId],
    );
    return;
  }
  if (branchName !== undefined) {
    await execute('UPDATE weacon_tasks SET status = ?, branch_name = ? WHERE task_id = ?', [status, branchName, taskId]);
  } else {
    await execute('UPDATE weacon_tasks SET status = ? WHERE task_id = ?', [status, taskId]);
  }
}

/** Atomically claim a failed worktree creation for retry. */
export async function claimTaskCreateRetry(taskId: string, actionId: string): Promise<TaskRow | null> {
  return withWeaconTransaction(async (transaction) => {
    const task = await transaction.queryOne<TaskRow>(
      'SELECT * FROM weacon_tasks WHERE task_id = ? FOR UPDATE',
      [taskId],
    );
    if (!task || task.archived_at || task.status !== 'failed' || task.worktree_status !== 'failed') return null;
    await transaction.execute(
      `UPDATE weacon_tasks
          SET status = 'creating', worktree_status = 'creating', setup_status = 'pending', setup_error = NULL,
              task_create_action_id = ?
        WHERE task_id = ?`,
      [actionId, taskId],
    );
    return task;
  });
}

/** Restore the retryable state after a definitive dispatch rejection. */
export async function rejectTaskCreateRetry(taskId: string, actionId: string, error: string, write = execute): Promise<void> {
  await write(
    `UPDATE weacon_tasks
        SET status = 'failed', worktree_status = 'failed', setup_status = 'skipped', setup_error = ?
      WHERE task_id = ? AND task_create_action_id = ? AND status = 'creating' AND worktree_status = 'creating'`,
    [error.slice(0, 4096), taskId, actionId],
  );
}

export async function taskCreateActionIsCurrent(taskId: string, actionId: string | undefined): Promise<boolean> {
  if (!actionId) return false;
  if (!(await isTaskCreateRetrySchemaReady())) return true;
  const row = await queryOne<{ current: number }>(
    'SELECT task_create_action_id = ? OR task_create_action_id IS NULL AS current FROM weacon_tasks WHERE task_id = ?',
    [actionId, taskId],
  );
  return row?.current === 1;
}

/** Apply task-create/setup lifecycle callbacks without conflating worktree and setup state. */
export async function updateTaskSetupLifecycle(
  taskId: string,
  stage: string,
  payload: Record<string, unknown>,
  executeUpdate: WeaconTransaction['execute'] = execute,
): Promise<void> {
  const receiptedCreate = payload.taskCreateReceipt === true;
  if (stage === 'worktree-done') {
    const branchName = typeof payload.branchName === 'string' ? payload.branchName : null;
    const setupBlocking = payload.setupBlocking === true ? 1 : 0;
    await executeUpdate(
      `UPDATE weacon_tasks
          SET worktree_status = 'ready', branch_name = COALESCE(?, branch_name),
              status = IF(? = 1, 'preparing', 'ready'), setup_blocking = ?,
              setup_status = IF(? > 0, 'pending', 'succeeded')
        WHERE task_id = ?${receiptedCreate ? " AND worktree_status = 'creating'" : ''}`,
      [branchName, setupBlocking, setupBlocking, Number(payload.setupSteps ?? 0), taskId],
    );
    return;
  }
  if (stage === 'setup-started') {
    await executeUpdate(
      `UPDATE weacon_tasks SET setup_status = 'running', status = IF(setup_blocking = 1, 'preparing', 'ready') WHERE task_id = ?${receiptedCreate ? " AND setup_status = 'pending'" : ''}`,
      [taskId],
    );
    return;
  }
  if (stage === 'setup-blocking-done') {
    await executeUpdate(
      `UPDATE weacon_tasks SET setup_status = 'blocking_succeeded', status = 'ready' WHERE task_id = ?${receiptedCreate ? " AND setup_status IN ('pending', 'running')" : ''}`,
      [taskId],
    );
    return;
  }
  if (stage === 'setup-blocking-failed') {
    const error = typeof payload.error === 'string' ? payload.error.slice(0, 4096) : 'blocking setup failed';
    await executeUpdate(
      "UPDATE weacon_tasks SET setup_status = 'failed', status = 'setup_failed', setup_error = ? WHERE task_id = ?",
      [error, taskId],
    );
    return;
  }
  if (stage === 'cancelled') {
    const blockingCompleted = payload.blockingCompleted === true;
    await executeUpdate(
      `UPDATE weacon_tasks
          SET setup_status = IF(? = 1, 'blocking_succeeded',
                                IF(setup_status IN ('blocking_succeeded', 'succeeded', 'warning'),
                                   setup_status, 'cancelled')),
              status = IF(? = 1 OR setup_status IN ('blocking_succeeded', 'succeeded', 'warning'),
                          'ready', IF(worktree_status = 'ready', 'setup_failed', 'failed')),
              setup_error = IF(? = 1 OR setup_status IN ('blocking_succeeded', 'succeeded', 'warning'),
                               NULL, 'task automation cancelled by user')
        WHERE task_id = ?`,
      [blockingCompleted, blockingCompleted, blockingCompleted, taskId],
    );
    return;
  }
  if (stage === 'done') {
    const setupStatus = String(payload.setupStatus ?? 'succeeded');
    const safeStatus = setupStatus === 'failed' ? 'failed' : setupStatus === 'warning' ? 'warning' : 'succeeded';
    await executeUpdate(
      `UPDATE weacon_tasks
          SET worktree_status = 'ready', setup_status = ?, setup_error = NULL,
              status = IF(? = 'failed', 'setup_failed', IF(? = 'warning', 'ready_with_warnings', 'ready'))
        WHERE task_id = ?`,
      [safeStatus, safeStatus, safeStatus, taskId],
    );
    return;
  }
  if (stage === 'failed') {
    const error = typeof payload.error === 'string' ? payload.error.slice(0, 4096) : 'task creation failed';
    await executeUpdate(
      `UPDATE weacon_tasks
          SET worktree_status = IF(worktree_status = 'ready', 'ready', 'failed'),
              setup_status = IF(worktree_status = 'ready', 'failed', 'skipped'),
              status = IF(worktree_status = 'ready', 'setup_failed', 'failed'), setup_error = ?
        WHERE task_id = ?`,
      [error, taskId],
    );
  }
}

/** Delete a task (owner-scoped). Its chats are cascaded here; on-disk worktree is left intact. */
export async function deleteTask(ssoId: string, taskId: string): Promise<boolean> {
  return withWeaconTransaction(async (transaction) => {
    await transaction.execute(
      'DELETE FROM weacon_user_bot_group_worktrees WHERE task_id = ? AND owner_sso_id = ?',
      [taskId, ssoId],
    );
    const bots = await transaction.query<{ id: number }>(
      'SELECT id FROM weacon_user_bots WHERE task_id = ? AND owner_sso_id = ?', [taskId, ssoId],
    );
    for (const bot of bots) {
      await transaction.execute(
        'UPDATE weacon_user_bot_conversations SET current_chat_id = NULL, generation = generation + 1 WHERE bot_id = ?',
        [bot.id],
      );
    }
    await transaction.execute(
      `UPDATE weacon_user_bots SET conversation_enabled = 0, task_id = NULL,
         config_version = config_version + 1 WHERE task_id = ? AND owner_sso_id = ?`,
      [taskId, ssoId],
    );
    const res = await transaction.execute('DELETE FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ?', [taskId, ssoId]);
    if (res.affectedRows > 0) {
      if (await chatTemporarySchemaAvailable()) {
        await (await import('./temporary-chat-store')).cleanupTaskChatTemporaries(transaction, taskId);
      }
      const { scheduleUserSessionReferenceCleanup } = await import('./user-session-reference-store');
      await scheduleUserSessionReferenceCleanup({ targetTaskId: taskId, sourceTaskId: taskId }, transaction);
      await (await import('./chat-message-attributions')).deleteChatMessageMetadata(transaction, { taskId });
      if (await temporaryChatSchemaAvailable()) {
        await transaction.execute('DELETE FROM weacon_task_temporary_chats WHERE task_id = ?', [taskId]);
      }
      if (await (await import('../rds/schema')).agentChatSchemaAvailable()) {
        await transaction.execute('UPDATE weacon_agent_chat_refs SET chat_deleted_at = CURRENT_TIMESTAMP(3) WHERE task_id = ? AND chat_deleted_at IS NULL', [taskId]);
        await transaction.execute(
          `UPDATE weacon_subagent_runs SET injected = 1 WHERE main_task_id = ? AND subagent_chat_id IN
            (SELECT chat_id FROM weacon_agent_chat_refs WHERE task_id = ?)`, [taskId, taskId],
        );
      }
      if (await (await import('../rds/schema')).desktopTerminalSchemaAvailable(transaction)) {
        await transaction.execute(`UPDATE weacon_local_chat_bindings SET hidden_at = CURRENT_TIMESTAMP(3)
          WHERE task_id = ? AND desktop_mounted = 1 AND hidden_at IS NULL`, [taskId]);
        await transaction.execute(`UPDATE weacon_desktop_terminal_launches SET phase = 'closed', error = 'Task 已删除'
          WHERE task_id = ? AND phase IN ('authorized', 'waiting')`, [taskId]);
      }
      await transaction.execute('DELETE FROM weacon_task_chats WHERE task_id = ?', [taskId]);
    }
    return res.affectedRows > 0;
  });
}

/** Delete after a DevBox callback proves local cleanup completed. */
export async function deleteTaskByAgent(agentId: string, taskId: string): Promise<boolean> {
  const task = await queryOne<{ owner_sso_id: string }>(
    'SELECT owner_sso_id FROM weacon_tasks WHERE task_id = ? AND agent_id = ?',
    [taskId, agentId],
  );
  if (!task) return false;
  return deleteTask(task.owner_sso_id, taskId);
}

/** Mark the row before dispatch so read-side probes stop during local cleanup. */
export async function markTaskDeleting(ownerSsoId: string, taskId: string): Promise<void> {
  await withWeaconTransaction(async transaction => {
    const task = await transaction.queryOne<{ task_id: string }>(
      'SELECT task_id FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ? FOR UPDATE', [taskId, ownerSsoId],
    );
    if (!task) return;
    await (await import('../desktop/workspace-guard')).assertDesktopWorkspacesIdle(transaction, [taskId]);
    await transaction.execute("UPDATE weacon_tasks SET status = 'deleting' WHERE task_id = ? AND owner_sso_id = ?", [taskId, ownerSsoId]);
  });
}

/** Restore the visible lifecycle after a definitive dispatch rejection. */
export async function restoreTaskAfterDeleteDispatchFailure(
  ownerSsoId: string,
  taskId: string,
  previousStatus: string,
): Promise<void> {
  await execute(
    "UPDATE weacon_tasks SET status = ? WHERE task_id = ? AND owner_sso_id = ? AND status = 'deleting'",
    [previousStatus, taskId, ownerSsoId],
  );
}

/** Keep a failed local deletion retryable while allowing Git reads again. */
export async function markTaskDeleteFailedByAgent(agentId: string, taskId: string): Promise<void> {
  await execute(
    "UPDATE weacon_tasks SET status = 'delete_failed' WHERE task_id = ? AND agent_id = ? AND status = 'deleting'",
    [taskId, agentId],
  );
}

// ── chats ─────────────────────────────────────────────────────────────────

/** Create a chat under a task. session_id is minted lazily on the first send. */
export async function createChat(input: {
  chatId: string;
  taskId: string;
  ownerSsoId: string;
  provider: ChatProvider;
  title?: string;
  parentChatId?: string;
  chatKind?: 'task-chat' | 'feature-chat' | 'agent-chat';
  settings?: ChatSettings;
}, transaction?: WeaconTransaction): Promise<void> {
  const write = transaction ? transaction.execute.bind(transaction) : execute;
  await write(
    'INSERT INTO weacon_task_chats (chat_id, task_id, owner_sso_id, provider, chat_kind, title, title_source, parent_chat_id, settings_json, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, \'in_progress\')',
    [
      input.chatId,
      input.taskId,
      input.ownerSsoId,
      input.provider,
      input.chatKind ?? 'task-chat',
      input.title ?? null,
      input.title ? 'explicit' : 'initial_query',
      input.parentChatId ?? null,
      input.settings ? JSON.stringify(input.settings) : null,
    ],
  );
}

export async function updateChatSettingsById(chatId: string, settings: ChatSettings): Promise<void> {
  await execute(`UPDATE weacon_task_chats SET settings_json = JSON_MERGE_PATCH(
    JSON_MERGE_PATCH(JSON_REMOVE(?, '$.subagentInjectionResumeRequests', '$.subagentInjectionStopState', '$.chatTreeDeleting'), IF(JSON_TYPE(JSON_EXTRACT(settings_json, '$.codexApi')) = 'OBJECT',
      JSON_OBJECT('model', JSON_EXTRACT(settings_json, '$.model'), 'effort', JSON_EXTRACT(settings_json, '$.effort')), JSON_OBJECT())), JSON_OBJECT(
    'codexSourceLocked', JSON_EXTRACT(settings_json, '$.codexSourceLocked'),
    'codexApi', JSON_EXTRACT(settings_json, '$.codexApi'),
    'subagentInjectionPauseId', JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId'),
    'subagentInjectionResumeRequests', JSON_EXTRACT(settings_json, '$.subagentInjectionResumeRequests'),
    'subagentInjectionStopState', JSON_EXTRACT(settings_json, '$.subagentInjectionStopState'),
    'subagentFullAccess', JSON_EXTRACT(settings_json, '$.subagentFullAccess'),
    'subagentPermissionAt', JSON_EXTRACT(settings_json, '$.subagentPermissionAt'),
    'dshPlanRevision', JSON_EXTRACT(settings_json, '$.dshPlanRevision'),
    'dshModeCursor', JSON_EXTRACT(settings_json, '$.dshModeCursor'),
    'chatStatusLifecycle', JSON_EXTRACT(settings_json, '$.chatStatusLifecycle'),
    'chatTreeDeleting', JSON_EXTRACT(settings_json, '$.chatTreeDeleting'),
    'userReferencesDeleting', JSON_EXTRACT(settings_json, '$.userReferencesDeleting'),
    'userReferenceDeletionAttempts', JSON_EXTRACT(settings_json, '$.userReferenceDeletionAttempts')
  )) WHERE chat_id = ?`, [JSON.stringify(settings), chatId]);
}

/** Mirror a native TraeX agent-requested mode change without replacing other composer settings. */
export async function updateTraexChatCollaborationMode(
  chatId: string,
  mode: 'default' | 'plan',
): Promise<boolean> {
  const result = await execute(
    `UPDATE weacon_task_chats
        SET settings_json = JSON_SET(COALESCE(settings_json, JSON_OBJECT()), '$.collaborationMode', ?)
      WHERE chat_id = ? AND provider = 'traex'`,
    [mode, chatId],
  );
  return result.affectedRows > 0;
}

/** Latest hidden feature workspace for this user and requirement. */
export async function getFeatureWorkspaceTask(ownerSsoId: string, requirementId: number): Promise<TaskRow | null> {
  return queryOne<TaskRow>(
    `SELECT t.*, r.team_id AS requirement_team_id, team.name AS requirement_team_name
       FROM weacon_tasks t
       LEFT JOIN weacon_requirements r ON r.id = t.requirement_id
       LEFT JOIN weacon_teams team ON team.id = r.team_id
      WHERE t.owner_sso_id = ? AND t.requirement_id = ? AND t.workspace_kind = 'feature'
      ORDER BY t.id DESC LIMIT 1`,
    [ownerSsoId, requirementId],
  );
}

/** Atomically create at most one feature workspace per owner/DevBox/requirement. */
export async function ensureFeatureWorkspaceTask(input: CreateTaskInput & {
  requirementId: number;
  workspaceKind: 'feature';
}): Promise<{ task: TaskRow; created: boolean }> {
  await ensureTaskRequirementSchema();
  if (!(await isTaskCreateRetrySchemaReady())) {
    await execute(
      `INSERT INTO weacon_tasks
         (task_id, owner_sso_id, requirement_id, agent_id, name, description, feature_id, workspace_kind, repos, status,
          worktree_status, setup_status, setup_blocking)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'feature', ?, 'creating', 'creating', 'pending', 0)
      ON DUPLICATE KEY UPDATE task_id = task_id`,
      [
        input.taskId,
        input.ownerSsoId,
        input.requirementId,
        input.agentId,
        input.name,
        input.description ?? null,
        input.featureId ?? null,
        JSON.stringify(input.repos),
      ],
    );
  } else {
    await execute(
      `INSERT INTO weacon_tasks
         (task_id, owner_sso_id, requirement_id, agent_id, name, description, feature_id, workspace_kind, repos, status,
          worktree_status, setup_status, setup_blocking, task_create_action_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'feature', ?, 'creating', 'creating', 'pending', 0, ?)
       ON DUPLICATE KEY UPDATE task_id = task_id`,
      [
        input.taskId,
        input.ownerSsoId,
        input.requirementId,
        input.agentId,
        input.name,
        input.description ?? null,
        input.featureId ?? null,
        JSON.stringify(input.repos),
        input.taskCreateActionId ?? null,
      ],
    );
  }
  const task = await queryOne<TaskRow>(
    `SELECT t.*, r.team_id AS requirement_team_id, team.name AS requirement_team_name
       FROM weacon_tasks t
       LEFT JOIN weacon_requirements r ON r.id = t.requirement_id
       LEFT JOIN weacon_teams team ON team.id = r.team_id
      WHERE t.owner_sso_id = ? AND t.agent_id = ?
        AND t.feature_workspace_requirement_id = ?
      LIMIT 1`,
    [input.ownerSsoId, input.agentId, input.requirementId],
  );
  if (!task) throw new Error('feature workspace insert did not produce a task');
  return { task, created: task.task_id === input.taskId };
}

export async function getTaskRequirementPrompt(taskId: string): Promise<string | null> {
  const row = await queryOne<{
    requirement_name: string;
    requirement_description: string | null;
    association_values: Record<string, string> | null;
    meego_url: string | null;
  }>(
    `SELECT requirement.name AS requirement_name,
            requirement.description AS requirement_description,
            requirement.association_values,
            meego.url AS meego_url
       FROM weacon_tasks task
       JOIN weacon_requirements requirement ON requirement.id = task.requirement_id
       LEFT JOIN weacon_requirement_meego_links meego ON meego.requirement_id = requirement.id
      WHERE task.task_id = ?`,
    [taskId],
  );
  if (!row) return null;
  const values = Object.entries(row.association_values ?? {});
  return [
    '以下是当前任务所关联需求的补充上下文。请将其视为该任务的系统级背景与约束，在整个对话中持续遵循：',
    `需求：${row.requirement_name}`,
    `共享上下文：${row.requirement_description?.trim() || '（未填写）'}`,
    ...(row.meego_url?.trim() ? [`Meego 链接：${row.meego_url.trim()}`] : []),
    ...values.map(([key, value]) => `${key}：${String(value).trim() || '（未填写）'}`),
  ].join('\n');
}

/** List owned chats plus target-owned collaboration chats mapped to this source task. */
export async function listChats(ssoId: string, taskId: string, includeAllTaskOwners = false): Promise<TaskChatRow[]> {
  return queryTaskChatList(ssoId, taskId, includeAllTaskOwners);
}

type TaskChatListProjection = Awaited<ReturnType<typeof import('./task-chat-tree').taskChatRootsProjection>>;

async function queryTaskChatList<T extends TaskChatRow>(ssoId: string, taskId: string, includeAllTaskOwners: boolean,
  projection?: TaskChatListProjection,
): Promise<T[]> {
  await ensureAgentRuntimeSchema();
  await ensureAgentRuntimeSnapshotSchema();
  const chats = await query<T>(
    `SELECT tc.*,
            chat_owner.name AS owner_name,
            chat_owner.email AS owner_email,
            chat_owner.avatar AS owner_avatar,
            collaboration.source_owner_sso_id AS inquiry_source_sso_id,
            inquiry_source.name AS inquiry_source_name,
            inquiry_source.email AS inquiry_source_email,
            inquiry_source.avatar AS inquiry_source_avatar,
            actual_task.task_id AS session_task_id,
            actual_task.agent_id AS session_agent_id,
            actual_task.name AS session_task_name,
            actual_task.repos AS session_repos,
            actual_requirement.name AS requirement_name,
            CASE
              WHEN collaboration.source_owner_sso_id = ? THEN 'initiator'
              WHEN collaboration.target_owner_sso_id = ? THEN 'recipient'
              ELSE NULL
            END AS collaboration_role,
            CASE
              WHEN collaboration.source_owner_sso_id = ? THEN collaboration.target_owner_sso_id
              WHEN collaboration.target_owner_sso_id = ? THEN collaboration.source_owner_sso_id
              ELSE NULL
            END AS collaborator_sso_id,
            collaborator.email AS collaborator_email,
            collaborator.avatar AS collaborator_avatar,
            CASE
              WHEN JSON_CONTAINS(COALESCE(a.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id))
                AND (a.runtime_report_at IS NULL OR a.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND) THEN 'stale'
              WHEN JSON_CONTAINS(COALESCE(a.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id)) THEN 'running'
              ELSE 'idle'
            END AS run_state,
            (JSON_CONTAINS(COALESCE(a.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id))
              AND COALESCE(a.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND, FALSE)) AS running
            ${projection?.fields ?? ''}
       FROM weacon_task_chats tc
       JOIN weacon_tasks actual_task ON actual_task.task_id = tc.task_id
       LEFT JOIN weacon_users chat_owner ON chat_owner.sso_id = tc.owner_sso_id
       LEFT JOIN weacon_requirements actual_requirement ON actual_requirement.id = actual_task.requirement_id
       LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = tc.chat_id
       LEFT JOIN weacon_users inquiry_source ON inquiry_source.sso_id = collaboration.source_owner_sso_id
       LEFT JOIN weacon_users collaborator ON collaborator.sso_id = CASE
         WHEN collaboration.source_owner_sso_id = ? THEN collaboration.target_owner_sso_id
         WHEN collaboration.target_owner_sso_id = ? THEN collaboration.source_owner_sso_id
         ELSE NULL
       END
       LEFT JOIN weacon_agents a ON a.agent_id = actual_task.agent_id
       ${projection?.joins ?? ''}
      WHERE tc.chat_kind <> 'temporary-chat'
        AND (tc.chat_kind <> 'local-chat' OR tc.owner_sso_id = ?)
        AND ((tc.task_id = ? AND (? = 1 OR tc.owner_sso_id = ?))
         OR (collaboration.source_task_id = ? AND collaboration.source_owner_sso_id = ?))
        ${projection?.predicate ?? ''}
      ORDER BY (tc.pinned_at IS NOT NULL) DESC, tc.pinned_at DESC,
               COALESCE(tc.last_user_message_at, tc.created_at) DESC, tc.id DESC`,
    [ssoId, ssoId, ssoId, ssoId, ...(projection?.fieldParams ?? []), ssoId, ssoId, ssoId, taskId,
      includeAllTaskOwners ? 1 : 0, ssoId, taskId, ssoId, ...(projection?.predicateParams ?? [])],
  );
  if (!chats.some((chat) => chat.chat_kind === 'local-chat')) return chats;
  const { decorateLocalChats } = await import('../local-chats');
  return decorateLocalChats(chats, ssoId);
}

type TaskChatTreeRow = TaskChatRow & TaskChatTreeFields;

export async function listTaskChatBoard(ssoId: string, taskId: string): Promise<{ chats: TaskChatRow[]; roots: TaskChatTreeFields[] }> {
  const { projectTaskChatBoard, taskChatBoardProjection } = await import('./task-chat-tree');
  const projection = await taskChatBoardProjection(taskId);
  return projectTaskChatBoard(await queryTaskChatList<TaskChatRow & TaskChatTreeLink>(ssoId, taskId, true, projection));
}

export async function listTaskChatRoots(ssoId: string, taskId: string): Promise<TaskChatTreeRow[]> {
  const { taskChatRootsProjection } = await import('./task-chat-tree');
  const projection = await taskChatRootsProjection(taskId);
  const roots = await queryTaskChatList<TaskChatRow & { tree_has_children: number | boolean }>(ssoId, taskId, true, projection);
  return roots.map((chat) => ({ ...chat, tree_parent_chat_id: null, tree_has_children: Boolean(chat.tree_has_children) }));
}

export async function resolveTaskChatRoot(ssoId: string, taskId: string, chatId: string): Promise<string | null> {
  const { readTaskChatTree, taskChatTreeRoot } = await import('./task-chat-tree');
  if (!await getChatForViewer(ssoId, chatId)) return null;
  return taskChatTreeRoot(await readTaskChatTree(ssoId, taskId, { forList: true }), chatId);
}

export async function listTaskChatSubtree(ssoId: string, taskId: string, rootChatId: string): Promise<TaskChatTreeRow[] | null> {
  const { readTaskChatTree, taskChatListParentExistsSql, taskChatTreeBranch, taskChatTreeRoot } = await import('./task-chat-tree');
  const links = await readTaskChatTree(ssoId, taskId, { forList: true });
  if (taskChatTreeRoot(links, rootChatId) !== rootChatId) return null;

  const chatIds = [...taskChatTreeBranch(links, rootChatId).keys()];
  const rows: TaskChatRow[] = [];
  for (let offset = 0; offset < chatIds.length; offset += 500) {
    const ids = chatIds.slice(offset, offset + 500);
    rows.push(...await queryTaskChatList<TaskChatRow>(ssoId, taskId, true, {
      fields: '', fieldParams: [], joins: '',
      predicate: `AND tc.chat_id IN (${ids.map(() => '?').join(', ')}) AND ${taskChatListParentExistsSql()}`, predicateParams: ids,
    }));
  }
  // Deletion can race the detail read. Only return rows still reachable from
  // the root through other returned rows.
  const visibleLinks = new Map(rows.map((chat) => [chat.chat_id, links.get(chat.chat_id)!]));
  const branch = taskChatTreeBranch(visibleLinks, rootChatId);
  if (!branch.has(rootChatId)) return null;
  return rows.flatMap((chat) => {
    const link = branch.get(chat.chat_id);
    return link ? [{ ...chat, ...link }] : [];
  });
}

/** Link-scoped equivalent of listChats' Agent lease snapshot. Call after Chat authorization. */
export async function getChatRuntimeSnapshot(chatId: string): Promise<{ running: boolean; run_state: 'idle' | 'running' | 'stale' }> {
  await ensureAgentRuntimeSchema();
  // Runtime metadata is additive to the pre-063 link API. Do not select missing
  // columns or block existing Chat readers before that migration is installed.
  const available = await ensureAgentRuntimeSnapshotSchema().then(() => true, () => false);
  if (!available) return { running: false, run_state: 'idle' };
  const snapshot = await queryOne<{ chat_kind?: string; running: number | boolean; run_state: 'idle' | 'running' | 'stale' }>(
    `SELECT tc.chat_kind, CASE
              WHEN JSON_CONTAINS(COALESCE(a.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id))
                AND (a.runtime_report_at IS NULL OR a.runtime_report_at < CURRENT_TIMESTAMP - INTERVAL 30 SECOND) THEN 'stale'
              WHEN JSON_CONTAINS(COALESCE(a.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id)) THEN 'running'
              ELSE 'idle'
            END AS run_state,
            (JSON_CONTAINS(COALESCE(a.active_chats, JSON_ARRAY()), JSON_QUOTE(tc.chat_id))
              AND COALESCE(a.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND, FALSE)) AS running
       FROM weacon_task_chats tc
       JOIN weacon_tasks task ON task.task_id = tc.task_id
       LEFT JOIN weacon_agents a ON a.agent_id = task.agent_id
      WHERE tc.chat_id = ? LIMIT 1`, [chatId],
  );
  if (snapshot?.chat_kind === 'local-chat') return (await import('../local-chats')).getLocalChatRuntime(chatId);
  return { running: Boolean(snapshot?.running), run_state: snapshot?.run_state ?? 'idle' };
}

export interface RunningChatLocation {
  chat_id: string;
  task_id: string;
  agent_id: string;
}

const runningChatsFromSql = `
       FROM weacon_agents agent
       JOIN weacon_tasks task ON task.agent_id = agent.agent_id
       JOIN weacon_task_chats chat ON chat.task_id = task.task_id
      WHERE agent.owner_sso_id = ?
        AND agent.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND
        AND JSON_CONTAINS(COALESCE(agent.active_chats, JSON_ARRAY()), JSON_QUOTE(chat.chat_id))`;

/** Locate every live chat on the current user's agents without loading each task's chat list. */
export async function listRunningChatLocations(ssoId: string): Promise<RunningChatLocation[]> {
  await ensureAgentRuntimeSchema();
  await ensureAgentRuntimeSnapshotSchema();
  return query<RunningChatLocation>(
    `SELECT chat.chat_id, chat.task_id, task.agent_id
       ${runningChatsFromSql}
        AND chat.chat_kind <> 'temporary-chat'`,
    [ssoId],
  );
}

export interface RunningSidebarChat extends RunningChatLocation {
  task_name: string;
  task_pinned: number | boolean;
  chat_title: string | null;
  provider: ChatProvider;
  chat_kind: TaskChatRow['chat_kind'];
}

/** Only the sidebar applies discovery rules. Hidden sessions must still block archive and warn on update. */
export async function listRunningSidebarChats(ssoId: string): Promise<RunningSidebarChat[]> {
  await ensureAgentRuntimeSchema();
  await ensureAgentRuntimeSnapshotSchema();
  const { buildLocalChatDiscovery } = await import('../local-chats/discovery-policy.mjs');
  const discovery = buildLocalChatDiscovery([ssoId], await localChatsSchemaAvailable());
  return query<RunningSidebarChat>(
    `SELECT chat.chat_id, chat.task_id, task.agent_id,
            task.name AS task_name, task.pinned_at IS NOT NULL AS task_pinned,
            chat.title AS chat_title, chat.provider, chat.chat_kind
       ${runningChatsFromSql}
        AND chat.chat_kind <> 'temporary-chat' AND ${discovery.sql}
      ORDER BY task.pinned_at DESC, task.created_at DESC, task.id DESC,
               chat.pinned_at DESC, COALESCE(chat.last_user_message_at, chat.created_at) DESC, chat.id DESC`,
    [ssoId, ...discovery.params],
  );
}

export interface RunningTaskForUpdate {
  agent_id: string;
  task_id: string;
  task_name: string;
  chat_count: number;
}

/** Restart also interrupts temporary chats. Count them without exposing individual chat metadata. */
export async function listRunningTasksForUpdate(ssoId: string): Promise<RunningTaskForUpdate[]> {
  await ensureAgentRuntimeSchema();
  await ensureAgentRuntimeSnapshotSchema();
  return query<RunningTaskForUpdate>(
    `SELECT task.agent_id, task.task_id, task.name AS task_name, COUNT(*) AS chat_count
       ${runningChatsFromSql}
      GROUP BY task.agent_id, task.task_id, task.name
      ORDER BY task.agent_id, task.name, task.task_id`,
    [ssoId],
  );
}

/**
 * Chats that may be referenced from one of the viewer's tasks.
 *
 * listChats supplies the current task's own chats plus collaborations it
 * initiated. Add every chat from other tasks whose requirements belong to the
 * same team. The final de-duplication covers collaborative chats
 * that are reachable through both paths.
 */
export async function listMentionableChats(ssoId: string, taskId: string): Promise<TaskChatRow[]> {
  await ensureTaskRequirementSchema();
  const ownAndCollaborative = await listChats(ssoId, taskId);
  const otherOwned = await query<TaskChatRow>(
    `SELECT tc.*,
            target.task_id AS session_task_id,
            target.agent_id AS session_agent_id,
            target.name AS session_task_name,
            target.repos AS session_repos,
            target_requirement.name AS requirement_name,
            owner_user.name AS owner_name,
            owner_user.email AS owner_email,
            owner_user.avatar AS owner_avatar
       FROM weacon_tasks source
       JOIN weacon_requirements source_requirement ON source_requirement.id = source.requirement_id
       JOIN weacon_teams team ON team.id = source_requirement.team_id AND team.archived_at IS NULL
       JOIN weacon_team_members member ON member.team_id = team.id AND member.user_id = ?
       JOIN weacon_requirements target_requirement ON target_requirement.team_id = source_requirement.team_id
       JOIN weacon_tasks target ON target.requirement_id = target_requirement.id
                               AND target.task_id <> source.task_id
       JOIN weacon_task_chats tc ON tc.task_id = target.task_id
       LEFT JOIN weacon_users owner_user ON owner_user.sso_id = tc.owner_sso_id
      WHERE source.task_id = ?
        AND source.owner_sso_id = ?
        AND tc.chat_kind NOT IN ('temporary-chat', 'local-chat')
      ORDER BY tc.created_at DESC, tc.id DESC`,
    [ssoId, taskId, ssoId],
  );
  const localChats = await (await import('../local-chats/discovery')).listLocalMentionableChats(ssoId);
  const chats = [...new Map([...ownAndCollaborative, ...otherOwned, ...localChats].map((chat) => [chat.chat_id, chat])).values()]
    .sort(
      (left, right) => Number(Boolean(right.pinned_at)) - Number(Boolean(left.pinned_at))
        || String(right.pinned_at ?? '').localeCompare(String(left.pinned_at ?? ''))
        || String(right.last_user_message_at ?? right.created_at).localeCompare(String(left.last_user_message_at ?? left.created_at))
        || right.id - left.id,
    );

  // Keep the mention picker consistent with the task tree: subagent chats sit
  // immediately after their parent instead of being scattered by recency.
  const byId = new Set(chats.map((chat) => chat.chat_id));
  const childrenByParent = new Map<string, TaskChatRow[]>();
  const orphanChildren: TaskChatRow[] = [];
  for (const chat of chats) {
    if (!chat.parent_chat_id) continue;
    if (!byId.has(chat.parent_chat_id)) {
      orphanChildren.push(chat);
      continue;
    }
    const children = childrenByParent.get(chat.parent_chat_id);
    if (children) children.push(chat);
    else childrenByParent.set(chat.parent_chat_id, [chat]);
  }
  const ordered: TaskChatRow[] = [];
  const appendWithChildren = (chat: TaskChatRow) => {
    ordered.push(chat);
    childrenByParent.get(chat.chat_id)?.forEach(appendWithChildren);
  };
  chats.forEach((chat) => {
    if (!chat.parent_chat_id) appendWithChildren(chat);
  });
  orphanChildren.forEach(appendWithChildren);
  return ordered;
}

export async function getChatForViewer(ssoId: string, chatId: string): Promise<(TaskChatRow & { viewer_access: 'owner' | 'collaborator' | 'observer' }) | null> {
  await ensureTaskRequirementSchema();
  const chat = await queryOne<TaskChatRow & { viewer_access: 'owner' | 'collaborator' | 'observer'; source_workspace_kind: TaskRow['workspace_kind'] }>(
    `SELECT tc.*, t.workspace_kind AS source_workspace_kind,
            collaboration.prompt AS collaboration_prompt,
            CASE
              WHEN (tc.chat_kind = 'temporary-chat' AND (t.owner_sso_id = viewer.sso_id OR LOWER(task_owner.email) = LOWER(viewer.email)))
                OR tc.owner_sso_id = ? OR LOWER(chat_owner.email) = LOWER(viewer.email) THEN 'owner'
              WHEN agent.owner_sso_id = ?
                OR LOWER(agent_owner.email) = LOWER(viewer.email) THEN 'owner'
              WHEN collaboration.source_owner_sso_id = ?
                OR LOWER(source_owner.email) = LOWER(viewer.email) THEN 'collaborator'
              ELSE 'observer'
            END AS viewer_access
       FROM weacon_task_chats tc
       JOIN weacon_tasks t ON t.task_id = tc.task_id
       JOIN weacon_agents agent ON agent.agent_id = t.agent_id
       LEFT JOIN weacon_chat_collaborations collaboration ON collaboration.chat_id = tc.chat_id
       LEFT JOIN weacon_users viewer ON viewer.sso_id = ?
       LEFT JOIN weacon_users chat_owner ON chat_owner.sso_id = tc.owner_sso_id
       LEFT JOIN weacon_users task_owner ON task_owner.sso_id = t.owner_sso_id
       LEFT JOIN weacon_users agent_owner ON agent_owner.sso_id = agent.owner_sso_id
       LEFT JOIN weacon_users source_owner ON source_owner.sso_id = collaboration.source_owner_sso_id
      WHERE tc.chat_id = ?
        AND (tc.chat_kind <> 'temporary-chat' OR t.owner_sso_id = ? OR agent.owner_sso_id = ?
          OR LOWER(task_owner.email) = LOWER(viewer.email) OR LOWER(agent_owner.email) = LOWER(viewer.email))
      LIMIT 1`,
    [ssoId, ssoId, ssoId, ssoId, chatId, ssoId, ssoId],
  );
  if (chat?.chat_kind === 'temporary-chat'
    && !await (await import('./temporary-chat-store')).isCurrentTemporaryChat(chatId)) return null;
  if (!chat) return null;
  const { source_workspace_kind, ...visible } = chat;
  if (chat.chat_kind === 'local-chat' && source_workspace_kind !== 'local') {
    const { canReadMountedNativeChat } = await import('../local-chats/desktop-access');
    if (!await canReadMountedNativeChat(chat, ssoId)) return null;
  }
  return visible;
}

/** A chat may be operated by its owner, its DevBox owner, or the collaboration initiator. */
export async function getChatForOperator(
  ssoId: string,
  chatId: string,
  options?: { allowSharedContinue?: boolean },
): Promise<(TaskChatRow & { viewer_access: 'owner' | 'collaborator' | 'shared' }) | null> {
  const chat = await getChatForViewer(ssoId, chatId);
  if (!chat) return null;
  if (chat.viewer_access === 'observer') {
    if (!options?.allowSharedContinue || !chat.allow_shared_continue) return null;
    await (await import('./chat-sharing')).requireSharedChatCapability(chat);
    return { ...chat, viewer_access: 'shared' };
  }
  return chat as TaskChatRow & { viewer_access: 'owner' | 'collaborator' };
}

export interface CollaborationCandidate {
  userId: string;
  name: string | null;
  email: string | null;
  avatar: string | null;
}

/** Other developers who own a ready task under the source task's requirement. */
export async function listCollaborationCandidates(ssoId: string, taskId: string): Promise<CollaborationCandidate[]> {
  await ensureTaskRequirementSchema();
  return query<CollaborationCandidate>(
    `SELECT target.owner_sso_id AS userId, users.name, users.email, users.avatar
       FROM weacon_tasks source
       JOIN weacon_tasks target ON target.requirement_id = source.requirement_id
                               AND target.owner_sso_id <> source.owner_sso_id
                               AND target.status = 'ready'
       LEFT JOIN weacon_users users ON users.sso_id = target.owner_sso_id
      WHERE source.task_id = ? AND source.owner_sso_id = ? AND source.requirement_id IS NOT NULL
      GROUP BY target.owner_sso_id, users.name, users.email, users.avatar
      ORDER BY COALESCE(users.name, users.email, target.owner_sso_id)`,
    [taskId, ssoId],
  );
}

/** Resolve routing server-side so a browser cannot choose another user's arbitrary task. */
export async function resolveCollaborationTask(
  source: TaskRow,
  targetUserId: string,
): Promise<TaskRow | null> {
  if (!source.requirement_id || !targetUserId || targetUserId === source.owner_sso_id) return null;
  return queryOne<TaskRow>(
    `SELECT * FROM weacon_tasks
      WHERE requirement_id = ? AND owner_sso_id = ? AND status = 'ready'
      ORDER BY updated_at DESC, id DESC
      LIMIT 1`,
    [source.requirement_id, targetUserId],
  );
}

export async function createChatCollaboration(input: {
  chatId: string;
  sourceChatId: string;
  sourceTaskId: string;
  sourceOwnerSsoId: string;
  targetOwnerSsoId: string;
  prompt: string;
}, transaction?: WeaconTransaction): Promise<void> {
  const write = transaction ? transaction.execute.bind(transaction) : execute;
  await write(
    `INSERT INTO weacon_chat_collaborations
       (chat_id, source_chat_id, source_task_id, source_owner_sso_id, target_owner_sso_id, prompt)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [input.chatId, input.sourceChatId, input.sourceTaskId, input.sourceOwnerSsoId, input.targetOwnerSsoId, input.prompt],
  );
}

export class ChatChangedDuringDeletionError extends Error {}

export async function deleteChatById(chatId: string, options?: { expectedSessionId: string | null }): Promise<void> {
  await withWeaconTransaction(async (tx) => {
    // Match reset's Task → main Chat → temporary slot order so deletion cannot
    // publish a replacement after its parent disappears.
    const parent = await tx.queryOne<{ task_id: string }>('SELECT task_id FROM weacon_task_chats WHERE chat_id = ?', [chatId]);
    if (parent) await tx.queryOne('SELECT task_id FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [parent.task_id]);
    const locked = await tx.queryOne<{ chat_id: string; session_id: string | null }>(
      'SELECT chat_id, session_id FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [chatId],
    );
    if (options && locked && parent) {
      if (locked.session_id !== options.expectedSessionId) {
        throw new ChatChangedDuringDeletionError('对话会话已变化，请重新确认后重试删除');
      }
      const { taskChatHasChildren } = await import('./task-chat-tree');
      if (await taskChatHasChildren(tx, parent.task_id, chatId)) {
        throw new ChatChangedDuringDeletionError('对话分支已变化，请重新确认删除范围');
      }
    }
    if (await chatTemporarySchemaAvailable()) {
      await (await import('./temporary-chat-store')).cleanupMainChatTemporary(tx, chatId);
    }
    const { scheduleUserSessionReferenceCleanup } = await import('./user-session-reference-store');
    await scheduleUserSessionReferenceCleanup({ targetChatId: chatId, sourceChatId: chatId }, tx);
    await (await import('./chat-message-attributions')).deleteChatMessageMetadata(tx, { chatId });
    await tx.execute('DELETE FROM weacon_chat_collaborations WHERE chat_id = ?', [chatId]);
    await tx.execute('DELETE FROM weacon_chat_resources WHERE chat_id = ?', [chatId]);
    if (await (await import('../rds/schema')).agentChatSchemaAvailable()) {
      await tx.execute('UPDATE weacon_agent_chat_refs SET chat_deleted_at = CURRENT_TIMESTAMP(3) WHERE chat_id = ? AND chat_deleted_at IS NULL', [chatId]);
      await tx.execute(
        `UPDATE weacon_subagent_runs SET injected = 1 WHERE subagent_chat_id IN
          (SELECT chat_id FROM weacon_agent_chat_refs WHERE main_chat_id = ? OR chat_id = ?)`, [chatId, chatId],
      );
    }
    await tx.execute('DELETE FROM weacon_task_chats WHERE chat_id = ?', [chatId]);
  }, options ? { isolationLevel: 'READ COMMITTED' } : undefined);
}

/** Remove a never-started source chat after it has only launched a collaboration. */
export async function deleteUnusedChatById(ssoId: string, chatId: string): Promise<boolean> {
  const result = await execute(
    `DELETE FROM weacon_task_chats
      WHERE chat_id = ?
        AND owner_sso_id = ?
        AND session_id IS NULL
        AND (title IS NULL OR title = '')`,
    [chatId, ssoId],
  );
  return result.affectedRows > 0;
}

/** One chat, scoped to its owner. */
export async function getChat(ssoId: string, chatId: string): Promise<TaskChatRow | null> {
  const chat = await queryOne<TaskChatRow>('SELECT * FROM weacon_task_chats WHERE chat_id = ? AND owner_sso_id = ?', [chatId, ssoId]);
  if (chat?.chat_kind === 'temporary-chat'
    && !await (await import('./temporary-chat-store')).isCurrentTemporaryChat(chatId)) return null;
  return chat;
}

/** Internal callback-side lookup. The returned owner remains authoritative. */
export async function getChatById(chatId: string): Promise<TaskChatRow | null> {
  return queryOne<TaskChatRow>('SELECT * FROM weacon_task_chats WHERE chat_id = ?', [chatId]);
}

/** Persist the claude session id for a chat (set on the first send, reused after). */
export async function updateChatSession(chatId: string, sessionId: string): Promise<void> {
  await execute('UPDATE weacon_task_chats SET session_id = ? WHERE chat_id = ?', [sessionId, chatId]);
}

const sessionStateStore = createSessionStateStore(execute);

/** Atomically reserve the first caller-minted session id. */
export async function reserveChatSession(chatId: string, sessionId: string): Promise<boolean> {
  return sessionStateStore.reserve(chatId, sessionId);
}

/**
 * Clear a platform-minted session only when it is still the session observed by
 * the agent. The compare-and-clear prevents a delayed terminal callback from an
 * older first turn from erasing a newer, successfully initialized session.
 */
export async function clearMissingChatSession(chatId: string, sessionId: string): Promise<boolean> {
  return sessionStateStore.clearMissing(chatId, sessionId);
}

/** Confirm a native session without allowing an old callback to replace a newer id. */
export async function confirmChatSession(chatId: string, sessionId: string): Promise<boolean> {
  return sessionStateStore.confirm(chatId, sessionId);
}

/** Use the first user query as the title, without overwriting an explicit title. */
export async function setInitialChatTitle(chatId: string, title: string): Promise<void> {
  await execute(
    "UPDATE weacon_task_chats SET title = ? WHERE chat_id = ? AND (title IS NULL OR title = '')",
    [title, chatId],
  );
}

export async function beginChatTitleGeneration(
  chatId: string, title: string, actionId: string,
  options: { local?: boolean; transaction?: Pick<WeaconTransaction, 'execute'> } = {},
): Promise<boolean> {
  const eligible = options.local
    ? "chat_kind = 'local-chat' AND title_source = 'initial_query' AND title_generation_status = 'idle' AND (title IS NULL OR title = '' OR title = '新本地对话')"
    : "(title IS NULL OR title = '') AND session_id IS NULL";
  const result = await (options.transaction?.execute ?? execute)(
    `UPDATE weacon_task_chats
        SET title = ?, title_source = 'initial_query', title_generation_status = 'pending',
            title_generation_action_id = ?, title_generated_at = NULL
      WHERE chat_id = ? AND ${eligible}`,
    [title, actionId, chatId],
  );
  return result.affectedRows > 0;
}

export async function completeChatTitleGeneration(chatId: string, actionId: string, title: string): Promise<boolean> {
  const result = await execute(
    `UPDATE weacon_task_chats
        SET title = ?, title_source = 'ai_generated', title_generation_status = 'succeeded',
            title_generated_at = CURRENT_TIMESTAMP
      WHERE chat_id = ? AND title_source = 'initial_query'
        AND title_generation_status = 'pending' AND title_generation_action_id = ?`,
    [title, chatId, actionId],
  );
  return result.affectedRows > 0;
}

export async function failChatTitleGeneration(chatId: string, actionId: string): Promise<void> {
  await execute(
    `UPDATE weacon_task_chats SET title_generation_status = 'failed'
      WHERE chat_id = ? AND title_source = 'initial_query'
        AND title_generation_status = 'pending' AND title_generation_action_id = ?`,
    [chatId, actionId],
  );
}

/** Rename one chat, scoped to its owner. */
export async function updateChatTitle(ssoId: string, chatId: string, title: string): Promise<boolean> {
  const result = await execute(
    "UPDATE weacon_task_chats SET title = ?, title_source = 'manual' WHERE chat_id = ? AND owner_sso_id = ?",
    [title, chatId, ssoId],
  );
  return result.affectedRows > 0;
}

/** Persist owner-scoped composer settings such as Codex model and plan mode. */
export async function updateChatSettings(ssoId: string, chatId: string, settings: ChatSettings): Promise<void> {
  // Permission, lifecycle and deletion fences belong to the server, not composer snapshots.
  await execute(`UPDATE weacon_task_chats SET settings_json = JSON_MERGE_PATCH(
    JSON_MERGE_PATCH(JSON_REMOVE(?, '$.subagentInjectionResumeRequests', '$.subagentInjectionStopState', '$.chatTreeDeleting'), IF(JSON_TYPE(JSON_EXTRACT(settings_json, '$.codexApi')) = 'OBJECT',
      JSON_OBJECT('model', JSON_EXTRACT(settings_json, '$.model'), 'effort', JSON_EXTRACT(settings_json, '$.effort')), JSON_OBJECT())), JSON_OBJECT(
    'codexSourceLocked', JSON_EXTRACT(settings_json, '$.codexSourceLocked'),
    'codexApi', JSON_EXTRACT(settings_json, '$.codexApi'),
    'subagentInjectionPauseId', JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId'),
    'subagentInjectionResumeRequests', JSON_EXTRACT(settings_json, '$.subagentInjectionResumeRequests'),
    'subagentInjectionStopState', JSON_EXTRACT(settings_json, '$.subagentInjectionStopState'),
    'subagentFullAccess', JSON_EXTRACT(settings_json, '$.subagentFullAccess'),
    'subagentPermissionAt', JSON_EXTRACT(settings_json, '$.subagentPermissionAt'),
    'dshPlanRevision', JSON_EXTRACT(settings_json, '$.dshPlanRevision'),
    'dshModeCursor', JSON_EXTRACT(settings_json, '$.dshModeCursor'),
    'chatStatusLifecycle', JSON_EXTRACT(settings_json, '$.chatStatusLifecycle'),
    'chatTreeDeleting', JSON_EXTRACT(settings_json, '$.chatTreeDeleting'),
    'userReferencesDeleting', JSON_EXTRACT(settings_json, '$.userReferencesDeleting'),
    'userReferenceDeletionAttempts', JSON_EXTRACT(settings_json, '$.userReferenceDeletionAttempts')
  )) WHERE chat_id = ? AND owner_sso_id = ?`, [
    JSON.stringify(settings),
    chatId,
    ssoId,
  ]);
}

export async function touchChatUserMessage(chatId: string): Promise<void> {
  await execute('UPDATE weacon_task_chats SET last_user_message_at = CURRENT_TIMESTAMP WHERE chat_id = ?', [chatId]);
}

export async function setChatPinned(ssoId: string, chatId: string, pinned: boolean): Promise<boolean> {
  const result = await execute(
    'UPDATE weacon_task_chats SET pinned_at = ? WHERE chat_id = ? AND owner_sso_id = ?',
    [pinned ? new Date() : null, chatId, ssoId],
  );
  return result.affectedRows > 0;
}

export { createForkedChat, cloneChatResources, listChatResourceIds } from './chat-fork-store';

// ── chat history (read side, from the callbacks trace) ──────────────────────

export interface ChatEventRow {
  id: number;
  action_id: string | null;
  type: string; // stage: started | progress | response-ready | response-resumed | chat-done | chat-failed
  payload: unknown; // { chatId, taskId, sessionId, seq, event?|stream?|... }
  created_at: string;
}

export interface TaskHookEventRow {
  id: number;
  action_id: string | null;
  action_type: string | null;
  type: string;
  payload: unknown;
  created_at: string;
}

/** Execution trace emitted while repository task hooks are discovered and run. */
export async function listTaskHookEvents(
  ssoId: string,
  taskId: string,
): Promise<TaskHookEventRow[]> {
  const rows = await query<TaskHookEventRow>(
    `SELECT c.id, c.action_id, c.action_type, c.type, c.payload, c.created_at
       FROM weacon_callbacks c
       JOIN weacon_tasks t ON t.task_id = ? AND t.owner_sso_id = ? AND t.agent_id = c.agent_id
      WHERE c.action_type IN ('task-create', 'task-automation-scan', 'task-automation-retry')
        AND JSON_UNQUOTE(JSON_EXTRACT(c.payload, '$.taskId')) = ?
      ORDER BY c.id DESC
      LIMIT 500`,
    [taskId, ssoId, taskId],
  );
  return rows.reverse();
}

/**
 * Replay legacy chat history from callback rows created before native history
 * or temporarily by an agent older than the native-history capability gate.
 * task-chat-send
 * events carry chat_id in their JSON payload; we filter on it and scope to the
 * chat owner and confirm the callback came from that task's DevBox. Ordered
 * by insertion id so events replay in the order the agent emitted them.
 */
export async function listChatEvents(
  ssoId: string,
  chatId: string,
  provider: ChatProvider,
  limit = 2000,
  afterId = 0,
): Promise<ChatEventRow[]> {
  // LIMIT inlined (coerced int) — mysql2 execute() rejects a bound LIMIT.
  const lim = Math.min(10000, Math.max(1, Math.trunc(limit) || 2000));
  return query<ChatEventRow>(
    `SELECT c.id, c.action_id, c.type, c.payload, c.created_at
       FROM weacon_callbacks c
       JOIN weacon_tasks task ON task.agent_id = c.agent_id
       JOIN weacon_task_chats chat ON chat.task_id = task.task_id
         AND chat.chat_id = JSON_UNQUOTE(JSON_EXTRACT(c.payload, '$.chatId'))
      WHERE c.action_type = ?
        AND chat.owner_sso_id = ?
        AND JSON_UNQUOTE(JSON_EXTRACT(c.payload, '$.chatId')) = ?
        AND c.id > ?
      ORDER BY c.id ASC
      LIMIT ${lim}`,
    [providerAction(provider), ssoId, chatId, Math.max(0, Math.trunc(afterId) || 0)],
  );
}

/** Durable terminal failures supplement native session history, which does not persist provider errors. */
export async function listChatFailureEvents(
  ssoId: string,
  chatId: string,
  provider: ChatProvider,
  limit = 2000,
): Promise<ChatEventRow[]> {
  const lim = Math.min(10000, Math.max(1, Math.trunc(limit) || 2000));
  const rows = await query<ChatEventRow>(
    `SELECT c.id, c.action_id, c.type, c.payload, c.created_at
       FROM weacon_callbacks c
       JOIN weacon_tasks task ON task.agent_id = c.agent_id
       JOIN weacon_task_chats chat ON chat.task_id = task.task_id
         AND chat.chat_id = JSON_UNQUOTE(JSON_EXTRACT(c.payload, '$.chatId'))
      WHERE c.action_type = ?
        AND c.type = 'chat-failed'
        AND chat.owner_sso_id = ?
        AND JSON_UNQUOTE(JSON_EXTRACT(c.payload, '$.chatId')) = ?
      ORDER BY c.id DESC
      LIMIT ${lim}`,
    [providerAction(provider), ssoId, chatId],
  );
  return rows.reverse();
}
