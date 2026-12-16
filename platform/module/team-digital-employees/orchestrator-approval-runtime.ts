import 'server-only';

import { UserAgentConfigError } from '../agent-configs/files';
import { withWeaconTransaction } from '../rds';
import { recordBotPushSent } from '../analytics/bot-links';
import { getUserBySsoId } from '../auth/users';
import { sendCardMessage } from '../lark/messages';
import { resolveOpenIdByEmail } from '../lark/users';
import { syncApprovalCards, withApprovalLink } from './approval-card-sync';
import { orchestratorApprovalSchemaAvailable, personalApprovalsSchemaAvailable } from '../rds/schema';
import { ChatCliOperationError, executeChatCliOperation } from '../tasks/chat-cli-operations';
import { ChatOperationRequestConflict } from '../tasks/chat-operation-requests';
import { orchestratorQueueReady } from '../tasks/orchestrator-queue-compat.mjs';
import { OrchestratorAccessError, OrchestratorTargetUnavailable, requireOrchestratorQueueReady } from './orchestrator-access';
import {
  approvedChatSend, buildOrchestratorApprovalCard, claimOrchestratorApprovalWork, getApprovedChatOperation, readApprovalInput,
  revalidatePendingApprovals, setApprovalOperator, settleOrchestratorApprovalWork, validateAgentApprovalTarget, validateApproval, validateApprovalTarget,
  type AgentApprovalInput, type DispatchApproval,
} from './orchestrator-approvals';

const RUNTIME_KEY = Symbol.for('weacon.orchestrator-approval-runtime');
type RuntimeGlobal = typeof globalThis & { [RUNTIME_KEY]?: NodeJS.Timeout };
let running = false;

async function dispatchApprovedAgent(row: DispatchApproval, input: AgentApprovalInput) {
  const { reserveAgentTaskDispatch, resolveDispatchConfig, wakeAgentTaskDispatch } = await import('../tasks/agent-task-dispatch');
  const result = await withWeaconTransaction(async (tx) => {
    const { target, grant, owner: actor } = await validateAgentApprovalTarget(row, input, tx);
    const config = await resolveDispatchConfig(actor, target, tx);
    return reserveAgentTaskDispatch({ agentId: row.source_agent_id, requestId: row.id, target, text: input.text },
      actor, config, row.input_hash, tx, undefined, grant);
  });
  wakeAgentTaskDispatch(result.row.id);
}

async function processApproval(row: DispatchApproval) {
  const settle = (result: Parameters<typeof settleOrchestratorApprovalWork>[1]) => settleOrchestratorApprovalWork(row, result);
  const notifying = row.status === 'notifying';
  const input = readApprovalInput(row);
  try {
    if (notifying && row.notification_expired) return settle({ status: 'failed', code: 'notification_failed' });
    requireOrchestratorQueueReady();
    if (notifying) {
      const owner = await getUserBySsoId(row.target_owner_sso_id);
      if (!owner?.email) throw new OrchestratorAccessError('目标所有者账号不可用');
      const openId = await resolveOpenIdByEmail(owner.email);
      if (row.operator_open_id && row.operator_open_id !== openId) {
        throw new OrchestratorAccessError('目标所有者的飞书身份已变更');
      }
      const target = await validateApproval(row, input);
      if (!row.operator_open_id && !await setApprovalOperator(row, openId)) return;
      const { card, link } = buildOrchestratorApprovalCard(row.id, input, undefined, Number(row.expires_at_ms));
      const content = await personalApprovalsSchemaAvailable() ? withApprovalLink(row.id, card) : card;
      const messageId = await sendCardMessage(openId, content, row.id);
      if (!messageId) throw new Error('Lark did not return a message ID');
      if (link && 'chat' in target) {
        await recordBotPushSent({ link, actorSsoId: row.target_owner_sso_id, provider: target.chat.provider, messageId, replyEnabled: false });
      }
      return settle({ status: 'pending', messageId });
    }
    if (input.kind === 'orca') {
      const { enqueueOrcaJob } = await import('../orca/dispatch');
      await enqueueOrcaJob(row, input);
      return settle({ status: 'sent' });
    }
    if (input.kind === 'agent') {
      const { readOrchestratorAgentDispatch } = await import('../tasks/agent-task-dispatch');
      if (!await readOrchestratorAgentDispatch(row.target_owner_sso_id, row.id, row.input_hash)) {
        await dispatchApprovedAgent(row, input);
      }
      return settle({ status: 'sent' });
    }
    if (await getApprovedChatOperation(row)) return settle({ status: 'sent' });
    const actor = await getUserBySsoId(row.actor_sso_id);
    if (!actor) throw new OrchestratorAccessError('派单发起人账号不可用');
    await validateApprovalTarget(row, input);
    await executeChatCliOperation(approvedChatSend(input.grant, row.request_id, input.text),
      { ssoId: row.actor_sso_id, email: actor.email ?? '', username: actor.username ?? '' }, input.grant.source, input.grant);
    return settle({ status: 'sent' });
  } catch (error) {
    if (error instanceof OrchestratorTargetUnavailable) {
      return row.expired ? settle({ status: 'failed', code: notifying ? 'notification_failed' : 'dispatch_failed' })
        : settle({ status: 'retry' });
    }
    if (error instanceof OrchestratorAccessError && error.status < 500) {
      return settle({ status: 'failed', code: 'authorization_changed' });
    }
    if (error instanceof ChatOperationRequestConflict || ((error instanceof ChatCliOperationError || error instanceof UserAgentConfigError) && error.status < 500)
      || row.expired) {
      return settle({ status: 'failed', code: notifying ? 'notification_failed' : 'dispatch_failed' });
    }
    return settle({ status: 'retry' });
  }
}

let syncingCards = false;

async function refreshCards() {
  if (syncingCards) return;
  syncingCards = true;
  try {
    if (await personalApprovalsSchemaAvailable()) await syncApprovalCards();
  } catch {
    console.error('[orchestrator-approval] could not sync approval cards');
  } finally {
    syncingCards = false;
  }
}

async function tick() {
  if (running || !orchestratorQueueReady()) return;
  running = true;
  try {
    if (!await orchestratorApprovalSchemaAvailable()) return;
    void refreshCards();
    const work = await claimOrchestratorApprovalWork();
    const outcomes = await Promise.allSettled(work.map(processApproval));
    if (outcomes.some(result => result.status === 'rejected')) {
      console.error('[orchestrator-approval] could not persist approval work result');
    }
    if (await personalApprovalsSchemaAvailable()) await revalidatePendingApprovals();
  } catch {
    console.error('[orchestrator-approval] could not load approval work');
  } finally {
    running = false;
  }
}

export function startOrchestratorApprovalRuntime() {
  const state = globalThis as RuntimeGlobal;
  if (state[RUNTIME_KEY]) return;
  state[RUNTIME_KEY] = setInterval(tick, 2_000);
  state[RUNTIME_KEY].unref();
}
