import 'server-only';

import { createHash } from 'node:crypto';
import { readConfigReference } from '../agent-configs/store';
import type { SessionIdentity } from '../auth';
import { queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { ensureChatSharingSchema, teamOrchestratorSchemaAvailable } from '../rds/schema';
import { insertAgentChat, requireAgentChatDevice } from '../tasks/agent-chats';
import { chatOperationRequestKey, commitChatCreation } from '../tasks/chat-operation-requests';
import { canCreateTaskChat, recordTaskChatCreation } from '../tasks/create-task-chat';
import { isChatProvider, type ChatProvider } from '../tasks/providers';
import type { TaskRow } from '../tasks/registry';
import { teamErrors } from '../teams/errors';
import { teamActorIds } from '../teams/http';
import { lockActiveTeamMember, requireActiveTeamMember } from '../teams/service';
import { OrchestratorAccessError } from './orchestrator-access';

interface LaunchConfig { taskId: string; devboxId: string; provider: ChatProvider; teamAgentId: number; revision: string }

async function getLaunchConfig(teamId: number, actor: SessionIdentity, tx?: WeaconTransaction): Promise<LaunchConfig> {
  const ids = teamActorIds(actor);
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const config = await query<LaunchConfig>(
    `SELECT c.task_id AS taskId, a.agent_id AS devboxId, c.ai_agent_provider AS provider,
            c.team_agent_id AS teamAgentId, c.orchestrator_revision AS revision
       FROM weacon_team_digital_employee_configs c
       JOIN weacon_agents a ON a.id = c.devbox_id AND a.owner_sso_id = c.devbox_owner_sso_id
      WHERE c.team_id = ? AND c.slot = 0 AND c.orchestrator_revision IS NOT NULL
        AND a.owner_sso_id IN (${ids.map(() => '?').join(',')})${tx ? ' FOR UPDATE' : ''}`,
    [teamId, ...ids],
  );
  if (!config) throw new OrchestratorAccessError('请先保存自己名下开发机的 Orchestrator 配置', 409);
  if (!config.taskId || !isChatProvider(config.provider) || !config.teamAgentId) {
    throw new OrchestratorAccessError('请先配置快捷建聊 Task 和 Agent', 409);
  }
  return config;
}

export async function disableOrchestrator(teamId: number, actor: SessionIdentity) {
  if (!await teamOrchestratorSchemaAvailable()) throw new OrchestratorAccessError('需要数据库迁移 079', 503);
  await withWeaconTransaction(async (tx) => {
    if ((await lockActiveTeamMember(tx, teamId, teamActorIds(actor))).role !== 'admin') throw teamErrors.notAdmin();
    await tx.execute(
      'UPDATE weacon_team_digital_employee_configs SET orchestrator_revision = NULL WHERE team_id = ? AND slot = 0', [teamId],
    );
  });
}

export async function launchOrchestratorChat(teamId: number, actor: SessionIdentity, requestId: string) {
  if (await requireActiveTeamMember(teamId, teamActorIds(actor)) !== 'admin') throw teamErrors.notAdmin();
  if (!await teamOrchestratorSchemaAvailable()) throw new OrchestratorAccessError('需要数据库迁移 079', 503);
  await ensureChatSharingSchema();
  const config = await getLaunchConfig(teamId, actor);
  await requireAgentChatDevice(config.devboxId, [config.provider]);
  const inputHash = createHash('sha256').update(JSON.stringify([teamId, config.taskId, config.devboxId, config.provider, config.teamAgentId])).digest('hex');
  const result = await withWeaconTransaction(async (tx) => {
    if ((await lockActiveTeamMember(tx, teamId, teamActorIds(actor))).role !== 'admin') throw teamErrors.notAdmin();
    const current = await getLaunchConfig(teamId, actor, tx);
    if (current.revision !== config.revision || current.taskId !== config.taskId || current.devboxId !== config.devboxId
      || current.provider !== config.provider || current.teamAgentId !== config.teamAgentId) {
      throw new OrchestratorAccessError('Orchestrator 配置已更新，请重试', 409);
    }
    const task = await tx.queryOne<TaskRow>('SELECT * FROM weacon_tasks WHERE task_id = ? AND agent_id = ? FOR UPDATE', [current.taskId, current.devboxId]);
    if (!task || !canCreateTaskChat(task)) throw new OrchestratorAccessError('用于快捷建聊的 Task 尚未就绪', 409);
    return commitChatCreation({ actorSsoId: actor.ssoId, requestId, agentId: config.devboxId, inputHash }, tx, async chatId => {
      const teamAgent = await readConfigReference(actor, { type: 'team', teamId }, Number(config.teamAgentId), tx);
      await insertAgentChat(tx, { config: teamAgent, chatId, taskId: task.task_id, ownerSsoId: actor.ssoId,
        actorSsoId: actor.ssoId, provider: config.provider, source: 'direct', title: teamAgent.name,
        requestKey: chatOperationRequestKey(actor.ssoId, requestId), inputHash });
      return { taskId: task.task_id, provider: config.provider };
    });
  });
  if (typeof result.body.chatId === 'string') await recordTaskChatCreation(actor.ssoId, result.body.chatId, config.taskId, config.provider);
  return result.body;
}
