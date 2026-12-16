import 'server-only';
import { dispatchAction } from '../agents/registry';
import type { LocalSessionLocator } from '../local-chats/types';
import type { ChatProvider } from './providers';

const CHUNK_BYTES = 768 * 1024;
const ANTIGRAVITY_HISTORY_FORMAT = 'antigravity-history-v1';

export interface ExportDescriptor {
  format?: string;
  byteSize: number;
  sha256: string;
  provider: ChatProvider;
}

function resultBody(dispatch: Awaited<ReturnType<typeof dispatchAction>>): Record<string, unknown> {
  const body = (dispatch.body ?? {}) as Record<string, unknown>;
  if (!dispatch.ok || body.ok !== true) throw new Error(String(body.error ?? `DevBox chat session transfer failed (${dispatch.status})`));
  if (!body.result || typeof body.result !== 'object' || Array.isArray(body.result)) {
    throw new Error('DevBox session transfer result is not confirmed; retry after the Agent completes the operation');
  }
  return body.result as Record<string, unknown>;
}

async function transferAction(agentId: string, payload: Record<string, unknown>, timeoutMs = 120_000): Promise<Record<string, unknown>> {
  return resultBody(await dispatchAction(agentId, { type: 'chat-session-transfer', payload }, { timeoutMs }));
}

export async function inspectNativeChatSession(input: {
  agentId: string;
  chatId: string;
  taskId: string;
  sessionId: string;
  provider: 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh';
}): Promise<{ supported: boolean; exists: boolean; active: boolean }> {
  const dispatch = await dispatchAction(input.agentId, {
    type: 'chat-session-transfer',
    payload: {
      operation: 'inspect-native',
      chatId: input.chatId,
      taskId: input.taskId,
      sessionId: input.sessionId,
      provider: input.provider,
    },
  }, { timeoutMs: 20_000 });
  const body = (dispatch.body ?? {}) as Record<string, unknown>;
  if (!dispatch.ok || body.ok !== true) {
    const error = String(body.error ?? `DevBox chat session inspection failed (${dispatch.status})`);
    // Rolling upgrade: old Agents know the transfer action but not inspection.
    if (error.includes('unsupported operation: inspect-native')) {
      return { supported: false, exists: true, active: false };
    }
    throw new Error(error);
  }
  const result = (body.result ?? {}) as Record<string, unknown>;
  return { supported: true, exists: result.exists === true, active: result.active === true };
}

export async function downloadChatSession(input: {
  sourceAgentId: string;
  targetAgentId: string;
  chatId: string;
  taskId: string;
  sessionId: string;
  provider: ChatProvider;
  transferId?: string;
  localSession?: LocalSessionLocator;
  assertSourceActive?: () => Promise<void>;
  assertActive?: () => Promise<void>;
}): Promise<ExportDescriptor & { snapshotAt: string }> {
  await input.assertActive?.();
  const snapshotAt = new Date().toISOString();
  const isAntigravity = input.provider === 'antigravity';
  if (isAntigravity && !input.transferId) throw new Error('Antigravity 引用缺少独立传输 ID');
  const transportChatId = input.transferId ?? input.chatId;
  const reference = isAntigravity ? { sourceChatId: input.chatId, format: ANTIGRAVITY_HISTORY_FORMAT } : {};
  let uploadStarted = false;
  let uploadComplete = false;
  try {
    const exported = await transferAction(input.sourceAgentId, {
      operation: 'export-init',
      chatId: transportChatId,
      taskId: input.taskId,
      sessionId: input.sessionId,
      provider: input.provider,
      ...reference,
      ...(isAntigravity && input.localSession ? { localSession: input.localSession } : {}),
    }) as unknown as ExportDescriptor;
    if (input.provider === 'dsh' && exported.format !== 'dsh-bundle-v1') throw new Error('来源 Agent 不支持完整 dsh 会话快照，请升级');
    const byteSize = Number(exported.byteSize);
    const sha256 = String(exported.sha256);
    if (isAntigravity && (exported.format !== ANTIGRAVITY_HISTORY_FORMAT || exported.provider !== input.provider
      || !Number.isSafeInteger(byteSize) || byteSize <= 0 || !/^[a-f0-9]{64}$/.test(sha256))) {
      throw new Error('来源 Agent 返回了无效的 Antigravity 会话快照');
    }
    await input.assertSourceActive?.();
    await input.assertActive?.();
    uploadStarted = true;
    const initialized = await transferAction(input.targetAgentId, {
      operation: 'upload-init',
      chatId: transportChatId,
      provider: input.provider,
      ...(input.provider === 'dsh' ? { format: 'dsh-bundle-v1' } : {}),
      ...(isAntigravity ? { ...reference, sourceTaskId: input.taskId, sourceSessionId: input.sessionId } : {}),
      byteSize,
      sha256,
    });
    let offset = Number(initialized.nextOffset) || 0;
    while (offset < byteSize) {
      await input.assertActive?.();
      const length = Math.min(CHUNK_BYTES, byteSize - offset);
      const chunk = await transferAction(input.sourceAgentId, { operation: 'export-read', chatId: transportChatId, offset, length,
        ...(isAntigravity ? { format: ANTIGRAVITY_HISTORY_FORMAT } : {}) });
      await input.assertActive?.();
      const dataBase64 = String(chunk.dataBase64 ?? '');
      if (!dataBase64) throw new Error('DevBox chat session transfer returned an empty chunk');
      const uploaded = await transferAction(input.targetAgentId, { operation: 'upload-chunk', chatId: transportChatId, offset, dataBase64 });
      const nextOffset = Number(uploaded.nextOffset);
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) throw new Error('DevBox chat session transfer did not advance');
      offset = nextOffset;
    }
    await input.assertActive?.();
    await transferAction(input.targetAgentId, { operation: 'upload-complete', chatId: transportChatId });
    uploadComplete = true;
    return { ...exported, byteSize, sha256, snapshotAt };
  } finally {
    if (isAntigravity) {
      const cleanup = [transferAction(input.sourceAgentId, {
        operation: 'export-cleanup', chatId: transportChatId, format: ANTIGRAVITY_HISTORY_FORMAT,
      }, 5_000)];
      if (uploadStarted && !uploadComplete) {
        cleanup.push(transferAction(input.targetAgentId, { operation: 'cleanup-transfer', chatId: transportChatId }, 5_000));
      }
      await Promise.allSettled(cleanup);
    }
  }
}

export async function materializeFeatureChatSession(input: {
  targetAgentId: string;
  chatId: string;
  requirementId: number;
  userName: string;
  sessionName: string;
  featureChatId: string;
}): Promise<string> {
  const result = await transferAction(input.targetAgentId, {
    operation: 'materialize-feature',
    chatId: input.chatId,
    featureId: String(input.requirementId),
    userName: input.userName,
    sessionName: input.sessionName,
    featureChatId: input.featureChatId,
  });
  return String(result.relativePath ?? '');
}

export async function prepareFeatureChatSessions(targetAgentId: string, requirementId: number, featureChatId: string): Promise<void> {
  await transferAction(targetAgentId, {
    operation: 'prepare-feature-sessions',
    chatId: featureChatId,
    featureId: String(requirementId),
    featureChatId,
  });
}

export async function publishFeatureChatSessions(targetAgentId: string, requirementId: number, featureChatId: string): Promise<void> {
  await transferAction(targetAgentId, {
    operation: 'publish-feature-sessions',
    chatId: featureChatId,
    featureId: String(requirementId),
    featureChatId,
  });
}

export async function discardFeatureChatSessions(targetAgentId: string, requirementId: number, featureChatId: string): Promise<void> {
  await transferAction(targetAgentId, {
    operation: 'discard-feature-sessions',
    chatId: featureChatId,
    featureId: String(requirementId),
    featureChatId,
  });
}

export async function ensureFeatureProviderSessions(input: {
  targetAgentId: string;
  taskId: string;
  requirementId: number;
}): Promise<void> {
  await transferAction(input.targetAgentId, {
    operation: 'ensure-feature-provider-sessions',
    chatId: 'feature-provider-setup',
    taskId: input.taskId,
    featureId: String(input.requirementId),
  });
}

export async function cleanupChatSessionTransfer(agentId: string, transferId: string, revoke = false): Promise<void> {
  const result = await transferAction(agentId, { operation: 'cleanup-transfer', chatId: transferId, ...(revoke ? { revoke: true } : {}) });
  if (revoke && result.revoked !== true) {
    // Keep the durable transfer index until an upgraded Agent can guarantee that
    // delayed requests cannot resurrect its export/upload files after cleanup.
    throw new Error('Agent 尚不支持永久取消 session 传输，请升级 weacon-agent；清理记录已保留以便重试');
  }
}
