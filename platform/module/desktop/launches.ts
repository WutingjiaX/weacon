import 'server-only';
import { createHmac } from 'node:crypto';
import { sessionSecret } from '../auth/config';
import { queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { desktopTerminalSchemaAvailable, localChatsSchemaAvailable } from '../rds/schema';
import { identityKey, LocalChatError } from '../local-chats/protocol';
import { lockActiveLocalAgent, type LocalAgentIdentity } from '../local-chats/store';
import type { LocalChatBinding, LocalChatEvent } from '../local-chats/types';
import { canCreateTaskChat } from '../tasks/create-task-chat';
import type { TaskRow } from '../tasks/registry';
import { desktopEnvironment, matchesLoginToken } from './login-policy.mjs';
import { desktopWorkspacesIdle } from './workspace-guard';

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type DesktopProvider = 'codex' | 'claude-code';
type Phase = 'authorized' | 'waiting' | 'registered' | 'closed';
interface Launch {
  launch_key: string; request_id: string; task_id: string; owner_sso_id: string; agent_id: string;
  binding_generation: string; provider: DesktopProvider; repo: string | null; resume_chat_id: string | null;
  phase: Phase; expires_at: Date; chat_id: string | null; session_key: string | null; error: string | null;
}
interface LocalBranch {
  folder_id: string; branch_kind: string; branch_name: string; branch_identity: string; cwd: string;
}

export function desktopTerminalEnvironment() {
  return desktopEnvironment(process.env.WEACON_DESKTOP_URL, basePath);
}

export async function desktopTerminalEnabled(): Promise<boolean> {
  return process.env.WEACON_DESKTOP_TERMINAL_ENABLED === '1' && Boolean(sessionSecret())
    && Boolean(desktopTerminalEnvironment()) && await desktopTerminalSchemaAvailable() && await localChatsSchemaAvailable();
}

export function validDesktopRequestId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

function grantFor(row: Launch): string {
  return createHmac('sha256', sessionSecret())
    .update(JSON.stringify(['desktop-terminal/v1', desktopTerminalEnvironment(), row.launch_key, row.task_id,
      row.provider, row.repo, row.resume_chat_id, new Date(row.expires_at).getTime()])).digest('base64url');
}

function receipt(row: Launch) {
  const expired = row.phase === 'authorized' && new Date(row.expires_at).getTime() <= Date.now();
  return { requestId: row.request_id, phase: expired ? 'closed' : row.phase, chatId: row.chat_id,
    error: expired ? '启动授权已过期' : row.error };
}

async function eligibleTask(tx: WeaconTransaction, taskId: string, identity: Pick<LocalAgentIdentity, 'ownerSsoId' | 'agentId'>, ready: boolean) {
  const task = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? FOR UPDATE', [taskId]);
  if (!task || task.owner_sso_id !== identity.ownerSsoId || task.agent_id !== identity.agentId
    || !['task', 'local'].includes(task.workspace_kind)) throw new LocalChatError('找不到本机任务', 404);
  if (task.status === 'deleting' || task.status === 'delete_failed' || (ready && (task.archived_at || task.archive_job_id
    || (task.workspace_kind === 'task' ? !canCreateTaskChat(task) : task.status !== 'ready')))) {
    throw new LocalChatError('任务正在回收、已归档或未就绪', 409);
  }
  const branch = task.workspace_kind === 'local' ? await tx.queryOne<LocalBranch>(
    `SELECT branch.folder_id, branch.branch_kind, branch.branch_name, branch.branch_identity, folder.cwd_absolute AS cwd
       FROM weacon_local_task_bindings branch JOIN weacon_local_folders folder ON folder.folder_id = branch.folder_id
      WHERE branch.task_id = ? AND branch.hidden_at IS NULL AND folder.archived_at IS NULL
        AND folder.owner_sso_id = ? AND folder.agent_id = ?`, [taskId, identity.ownerSsoId, identity.agentId],
  ) : null;
  if (task.workspace_kind === 'local' && !branch) throw new LocalChatError('本地目录或分支已不可用', 409);
  return { task, branch };
}

async function ownedDevice(tx: WeaconTransaction, owner: string, agentId: string): Promise<LocalAgentIdentity> {
  const agent = await tx.queryOne<{ owner_sso_id: string; device_type: string; status: string }>(
    'SELECT owner_sso_id, device_type, status FROM weacon_agents WHERE agent_id = ? FOR UPDATE', [agentId],
  );
  const key = await tx.queryOne<{ key_value: string; owner_sso_id: string }>(
    'SELECT key_value, owner_sso_id FROM weacon_devbox_keys WHERE agent_id = ? AND consumed_at IS NOT NULL ORDER BY consumed_at DESC, id DESC LIMIT 1',
    [agentId],
  );
  if (!agent || agent.owner_sso_id !== owner || agent.device_type !== 'local' || !key || key.owner_sso_id !== owner) {
    throw new LocalChatError('当前账号未绑定此本机设备', 404);
  }
  return { ownerSsoId: owner, agentId, bindingGeneration: identityKey(key.key_value), bindingKey: key.key_value };
}

function rowKey(identity: Pick<LocalAgentIdentity, 'ownerSsoId' | 'agentId' | 'bindingGeneration'>, requestId: string): string {
  return identityKey(identity.ownerSsoId, identity.agentId, identity.bindingGeneration, requestId);
}

async function resumeBinding(tx: WeaconTransaction, row: Launch | Pick<Launch, 'resume_chat_id' | 'task_id' | 'owner_sso_id' | 'agent_id' | 'binding_generation' | 'provider'>) {
  if (!row.resume_chat_id) return null;
  const binding = await tx.queryOne<LocalChatBinding>(
    `SELECT b.* FROM weacon_local_chat_bindings b JOIN weacon_task_chats c ON c.chat_id = b.chat_id
      WHERE b.chat_id = ? AND b.task_id = ? AND b.owner_sso_id = ? AND b.agent_id = ?
        AND b.binding_generation = ? AND b.provider = ? AND b.hidden_at IS NULL
        AND c.chat_kind = 'local-chat' AND c.owner_sso_id = b.owner_sso_id AND c.task_id = b.task_id`,
    [row.resume_chat_id, row.task_id, row.owner_sso_id, row.agent_id, row.binding_generation, row.provider],
  );
  if (!binding) throw new LocalChatError('原生会话不可恢复或设备绑定已变化', 404);
  return binding;
}

export async function issueDesktopLaunch(owner: string, taskId: string, input: Record<string, unknown>) {
  if (!await desktopTerminalEnabled()) throw new LocalChatError('桌面终端暂不可用', 503);
  const { requestId, provider } = input;
  const repo = input.repo ?? null;
  const resume = input.chatId ?? null;
  if (!validDesktopRequestId(requestId) || (provider !== 'codex' && provider !== 'claude-code')
    || (repo !== null && (typeof repo !== 'string' || repo.length > 255 || !repo))
    || (resume !== null && (!validDesktopRequestId(resume) || repo !== null))
    || Object.keys(input).some(key => !['requestId', 'provider', 'repo', 'chatId'].includes(key))) {
    throw new LocalChatError('无效的终端启动请求');
  }
  const target = await queryOneWeaconRow<{ agent_id: string }>(
    'SELECT agent_id FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ?', [taskId, owner],
  );
  if (!target) throw new LocalChatError('找不到本机任务', 404);
  return withWeaconTransaction(async (tx) => {
    const identity = await ownedDevice(tx, owner, target.agent_id);
    const { task } = await eligibleTask(tx, taskId, identity, true);
    if (repo && (task.workspace_kind !== 'task' || !task.repos.some(value => value.name === repo))) {
      throw new LocalChatError('所选仓库已变更，请重新选择', 409);
    }
    const key = rowKey(identity, requestId);
    let row = await tx.queryOne<Launch>('SELECT * FROM weacon_desktop_terminal_launches WHERE launch_key = ? FOR UPDATE', [key]);
    if (!row) {
      await tx.execute(`DELETE FROM weacon_desktop_terminal_launches
        WHERE phase = 'authorized' AND expires_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY LIMIT 64`);
      await resumeBinding(tx, { resume_chat_id: resume, task_id: taskId, owner_sso_id: owner, agent_id: identity.agentId,
        binding_generation: identity.bindingGeneration, provider });
      await tx.execute(`INSERT INTO weacon_desktop_terminal_launches
        (launch_key, request_id, task_id, owner_sso_id, agent_id, binding_generation, provider, repo, resume_chat_id, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, TIMESTAMPADD(MINUTE, 5, UTC_TIMESTAMP(3)))`,
      [key, requestId, taskId, owner, identity.agentId, identity.bindingGeneration, provider, repo, resume]);
      row = (await tx.queryOne<Launch>('SELECT * FROM weacon_desktop_terminal_launches WHERE launch_key = ?', [key]))!;
    }
    if (row.task_id !== taskId || row.provider !== provider || row.repo !== repo || row.resume_chat_id !== resume) {
      throw new LocalChatError('请求 ID 已用于另一终端', 409);
    }
    return { ...receipt(row), agentId: identity.agentId, grant: receipt(row).phase === 'authorized' ? grantFor(row) : undefined };
  });
}

export async function readDesktopLaunch(owner: string, taskId: string, requestId: string) {
  if (!validDesktopRequestId(requestId) || !await desktopTerminalSchemaAvailable()) throw new LocalChatError('找不到启动回执', 404);
  return withWeaconTransaction(async (tx) => {
    const task = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? AND owner_sso_id = ?', [taskId, owner]);
    if (!task) throw new LocalChatError('找不到启动回执', 404);
    const identity = await ownedDevice(tx, owner, task.agent_id);
    const row = await tx.queryOne<Launch>('SELECT * FROM weacon_desktop_terminal_launches WHERE launch_key = ? AND task_id = ?',
      [rowKey(identity, requestId), taskId]);
    if (!row) throw new LocalChatError('找不到启动回执', 404);
    return receipt(row);
  });
}

export async function desktopLaunchFromAgent(identity: LocalAgentIdentity, input: Record<string, unknown>) {
  const { requestId, operation, taskId } = input;
  if (!await desktopTerminalSchemaAvailable()) throw new LocalChatError('无效的启动引用', 404);
  if (operation === 'workspace-idle') {
    if (typeof taskId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(taskId)) throw new LocalChatError('无效的 Task 标识');
    return withWeaconTransaction(async (tx) => {
      await lockActiveLocalAgent(tx, identity);
      // The Web delete path may already have marked this Task as deleting.
      // A shared DevBox also executes Tasks owned by its authorized users.
      const task = await tx.queryOne<{ task_id: string }>(`SELECT task_id FROM weacon_tasks
        WHERE task_id = ? AND agent_id = ? FOR UPDATE`, [taskId, identity.agentId]);
      if (!task) throw new LocalChatError('找不到本机任务', 404);
      return { workspaceIdle: await desktopWorkspacesIdle(tx, [taskId]) };
    });
  }
  if (!validDesktopRequestId(requestId)) throw new LocalChatError('无效的启动引用', 404);
  if (operation !== 'closed' && !await desktopTerminalEnabled()) throw new LocalChatError('桌面终端暂不可用', 503);
  return withWeaconTransaction(async (tx) => {
    await lockActiveLocalAgent(tx, identity);
    if (operation === 'closed') {
      const known = await tx.queryOne<{ launch_key: string }>(
        'SELECT launch_key FROM weacon_desktop_terminal_launches WHERE request_id = ? AND owner_sso_id = ? AND agent_id = ? LIMIT 1',
        [requestId, identity.ownerSsoId, identity.agentId],
      );
      if (!known) throw new LocalChatError('启动回执不属于当前设备绑定账号', 404);
      // A same-owner rebind can report that the previously reserved process
      // exited. Its old grant still cannot start a new process.
      await tx.execute(`UPDATE weacon_desktop_terminal_launches
        SET terminal_closed_at = UTC_TIMESTAMP(3),
            error = IF(phase = 'waiting', '终端已退出，未登记会话', error),
            phase = IF(phase = 'waiting', 'closed', phase)
        WHERE request_id = ? AND owner_sso_id = ? AND agent_id = ? AND terminal_closed_at IS NULL
          AND phase IN ('waiting', 'registered')`, [requestId, identity.ownerSsoId, identity.agentId]);
      return { requestId };
    }
    const key = rowKey(identity, requestId);
    const candidate = await tx.queryOne<Launch>('SELECT * FROM weacon_desktop_terminal_launches WHERE launch_key = ?', [key]);
    if (!candidate) throw new LocalChatError('启动授权不属于当前设备', 404);
    const { task, branch } = await eligibleTask(tx, candidate.task_id, identity, true);
    const row = await tx.queryOne<Launch>('SELECT * FROM weacon_desktop_terminal_launches WHERE launch_key = ? FOR UPDATE', [key]);
    if (!row || (operation !== 'prepare' && operation !== 'consume') || typeof input.grant !== 'string'
      || !matchesLoginToken(input.grant, grantFor(row)) || receipt(row).phase !== 'authorized') {
      throw new LocalChatError('启动授权无效、已消费或已过期', 409);
    }
    const existing = await resumeBinding(tx, row);
    if (operation === 'consume') {
      await tx.execute('UPDATE weacon_desktop_terminal_launches SET phase = ?, chat_id = ? WHERE launch_key = ?',
        [existing ? 'registered' : 'waiting', existing?.chat_id ?? null, row.launch_key]);
    }
    return { taskId: task.task_id, taskName: task.name, kind: task.workspace_kind, repo: row.repo, branch, provider: row.provider,
      environment: desktopTerminalEnvironment(), existing: existing && { chatId: existing.chat_id, locatorId: existing.locator_id,
        providerHomeKey: existing.provider_home_key, sessionId: existing.native_session_id } };
  });
}

/** Called under the existing device lock, within the same transaction as Chat registration. */
export async function desktopAttachment(tx: WeaconTransaction, event: LocalChatEvent, identity: LocalAgentIdentity, sessionKey: string) {
  if (!event.desktopRequestId || !await desktopTerminalSchemaAvailable(tx)) throw new LocalChatError('桌面会话启动引用不可用', 409);
  const row = await tx.queryOne<Launch>('SELECT * FROM weacon_desktop_terminal_launches WHERE launch_key = ? FOR UPDATE',
    [rowKey(identity, event.desktopRequestId)]);
  if (!row || row.provider !== event.provider || row.resume_chat_id || !['waiting', 'registered'].includes(row.phase)
    || (row.session_key && row.session_key !== sessionKey)) throw new LocalChatError('原生会话与启动回执不匹配', 409);
  if (row.chat_id) return { row, folderId: null };
  const { branch } = await eligibleTask(tx, row.task_id, identity, false);
  return { row, folderId: branch?.folder_id ?? null };
}

export async function completeDesktopAttachment(tx: WeaconTransaction, row: Launch, sessionKey: string, chatId: string) {
  await tx.execute(`UPDATE weacon_desktop_terminal_launches SET phase = 'registered', session_key = ?, chat_id = ?
     WHERE launch_key = ?`, [sessionKey, chatId, row.launch_key]);
}
