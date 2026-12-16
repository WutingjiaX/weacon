import 'server-only';
import {
  type WeaconTransaction,
  executeWeacon as execute,
  queryWeaconRows,
  queryOneWeaconRow as queryOne,
} from '../rds';
import { ensureAgentRuntimeSchema } from '../rds/schema';

// Weacon Platform — subagent 派发记录数据访问层
// ===========================================================================
// 平台侧「Subagent MCP 派发」的归属与生命周期表 weacon_subagent_runs：
//   一次 dispatch_subagent 派发 = 一行；subagent_chat_id 是新建的独立 chat，
//   main_chat_id 指向发起它的 main chat。subagent 完成后其结论作为新 user turn
//   注入 main chat（见 module/tasks/subagent-inject.ts 与 /api/callback）。
// 风格对齐 registry.ts：raw parameterized SQL，owner_sso_id 归属隔离。
// ===========================================================================

export type SubagentRunStatus = 'dispatched' | 'running' | 'done' | 'failed';

export interface SubagentRunRow {
  id: number;
  subagent_chat_id: string;
  subagent_session_id: string | null;
  main_chat_id: string;
  main_session_id: string | null;
  main_task_id: string;
  owner_sso_id: string;
  label: string | null;
  prompt: string;
  status: SubagentRunStatus;
  answer: string | null;
  injected: number | boolean;
  created_at: string;
  updated_at: string;
}

/** Record a freshly dispatched subagent run (status starts at 'dispatched'). */
export async function createSubagentRun(input: {
  subagentChatId: string;
  subagentSessionId: string | null;
  mainChatId: string;
  mainSessionId: string | null;
  mainTaskId: string;
  ownerSsoId: string;
  label?: string | null;
  prompt: string;
}, tx?: WeaconTransaction): Promise<void> {
  await (tx ? tx.execute.bind(tx) : execute)(
    `INSERT INTO weacon_subagent_runs
       (subagent_chat_id, subagent_session_id, main_chat_id, main_session_id, main_task_id, owner_sso_id, label, prompt, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'dispatched')`,
    [
      input.subagentChatId,
      input.subagentSessionId,
      input.mainChatId,
      input.mainSessionId,
      input.mainTaskId,
      input.ownerSsoId,
      input.label ?? null,
      input.prompt,
    ],
  );
}

/** Resolve the run a subagent chat belongs to (null if the chat is not a subagent). */
export async function getSubagentRunByChatId(subagentChatId: string): Promise<SubagentRunRow | null> {
  await ensureAgentRuntimeSchema();
  return queryOne<SubagentRunRow>(
    'SELECT * FROM weacon_subagent_runs WHERE subagent_chat_id = ?',
    [subagentChatId],
  );
}

export interface PendingInjection {
  run_id?: string;
  result_status?: string;
  status?: SubagentRunStatus;
  prompt?: string;
  created_at?: string;
  subagent_chat_id: string;
  main_chat_id: string;
  answer: string | null;
  label: string | null;
}

// Older failed rows and synchronous dispatch rejections have no answer to deliver.
const PENDING_INJECTION_FILTER = "(status = 'done' OR (status = 'failed' AND answer IS NOT NULL)) AND injected = 0";

/**
 * Runs whose subagent has finished but whose conclusion has not yet been
 * injected into the main chat (injected=0), oldest first. This is the durable source of
 * truth for the injector — it survives platform restarts and never loses a conclusion to a
 * transient in-memory queue error. Filter to one main chat.
 */
export async function listPendingInjections(mainChatId: string): Promise<PendingInjection[]> {
  await ensureAgentRuntimeSchema();
  return queryWeaconRows<PendingInjection>(
    `SELECT subagent_chat_id, main_chat_id, answer, label, created_at, status, prompt
       FROM weacon_subagent_runs
      WHERE main_chat_id = ? AND ${PENDING_INJECTION_FILTER}
      ORDER BY created_at, id`,
    [mainChatId],
  );
}

/** Mark a subagent run finished and store its final answer for injection. */
export async function updateSubagentSession(chatId: string, sessionId: string): Promise<void> {
  await execute('UPDATE weacon_subagent_runs SET subagent_session_id = ? WHERE subagent_chat_id = ?', [sessionId, chatId]);
}

export async function listRecoverableSubagentMainIds(): Promise<string[]> {
  // Paused chats must not occupy the bounded recovery batch indefinitely.
  const rows = await queryWeaconRows<{ main_chat_id: string }>(
    `SELECT DISTINCT main_chat_id FROM weacon_subagent_runs WHERE ${PENDING_INJECTION_FILTER}
       AND main_chat_id IN (SELECT chat_id FROM weacon_task_chats
         WHERE JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId') IS NULL) LIMIT 100`,
  );
  return rows.map((row) => row.main_chat_id);
}

export async function markSubagentRunDone(subagentChatId: string, answer: string | null): Promise<void> {
  await execute(
    "UPDATE weacon_subagent_runs SET status = 'done', answer = ? WHERE subagent_chat_id = ? AND status = 'dispatched'",
    [answer, subagentChatId],
  );
}

/** Callback failures carry an answer for injection; synchronous rejections do not. */
export async function markSubagentRunFailed(subagentChatId: string, answer: string | null = null, tx?: WeaconTransaction): Promise<void> {
  await (tx ? tx.execute.bind(tx) : execute)(
    "UPDATE weacon_subagent_runs SET status = 'failed', answer = ? WHERE subagent_chat_id = ? AND status = 'dispatched'",
    [answer, subagentChatId],
  );
}

/** Flag that the run's answer has been injected into the main chat as a new turn. */
export async function markSubagentRunInjected(subagentChatId: string): Promise<void> {
  await execute(
    'UPDATE weacon_subagent_runs SET injected = 1 WHERE subagent_chat_id = ?',
    [subagentChatId],
  );
}
