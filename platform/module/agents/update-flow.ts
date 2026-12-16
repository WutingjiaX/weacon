/** A validated peer response proves that retrying the same target cannot succeed. */
export class DeviceUpdatePermanentError extends Error {}

export type UpdateStage = 'updating-agent' | 'reconnecting' | 'updating-plugin' | 'verifying' | 'done' | 'failed' | 'unknown';
export interface PluginUpdateResult { provider: string; providerHome: string; status: string; message?: string }
export interface DeviceUpdate {
  actionId: string;
  agentId: string;
  ownerSsoId: string;
  targetVersion: string;
  weaconUrl: string;
  stage: UpdateStage;
  outcome?: 'success' | 'needs-action' | 'partial-failure' | 'failed';
  agentResult?: unknown;
  awaitingAgentReceipt?: true;
  agentInstanceBeforeRestart?: string;
  pluginResults?: PluginUpdateResult[];
  error?: string;
  createdAt: number;
  startedAt?: number;
  attempt?: number;
  history?: Array<{ stage: UpdateStage; at: number; error?: string }>;
}
export interface UpdateDependencies {
  update(job: DeviceUpdate): Promise<{ accepted: boolean; uncertain?: boolean; result?: unknown; error?: string; agentInstanceBeforeRestart?: string }>;
  ready(job: DeviceUpdate): Promise<boolean>;
  plugins(job: DeviceUpdate): Promise<PluginUpdateResult[]>;
  verify(job: DeviceUpdate): Promise<PluginUpdateResult[]>;
}
export const terminalUpdate = (stage: UpdateStage) => stage === 'done' || stage === 'failed';

export async function advanceDeviceUpdate(job: DeviceUpdate, deps: UpdateDependencies): Promise<DeviceUpdate> {
  if (terminalUpdate(job.stage)) return job;
  const timedOut = Date.now() - (job.startedAt ?? job.createdAt) > 15 * 60_000;
  if (job.stage === 'updating-agent' || (job.stage === 'unknown' && job.awaitingAgentReceipt)) {
    const reply = await deps.update(job);
    if (reply.uncertain) return { ...job, stage: timedOut ? 'unknown' : job.stage, awaitingAgentReceipt: true, error: '等待开发机返回本次更新回执' };
    if (!reply.accepted) return { ...job, stage: 'failed', outcome: 'failed', awaitingAgentReceipt: undefined, error: reply.error || 'Agent 更新失败' };
    return { ...job, stage: 'reconnecting', awaitingAgentReceipt: undefined,
      agentResult: reply.result, agentInstanceBeforeRestart: reply.agentInstanceBeforeRestart,
      startedAt: job.stage === 'unknown' ? Date.now() : job.startedAt, error: undefined };
  }
  if (job.stage !== 'unknown' && timedOut) return { ...job, stage: 'unknown', error: '更新结果尚未确认，请检查连接后重试检测' };
  switch (job.stage) {
    case 'unknown':
    case 'reconnecting':
      return await deps.ready(job) ? { ...job, stage: 'updating-plugin', startedAt: job.stage === 'unknown' ? Date.now() : job.startedAt, error: undefined } : job;
    case 'updating-plugin': {
      const results = await deps.plugins(job);
      return { ...job, stage: 'verifying', pluginResults: results, error: undefined };
    }
    case 'verifying': {
      const results = await deps.verify(job);
      const bad = results.filter(item => !['ready', 'needs-trust'].includes(item.status));
      const pendingTrust = results.some(item => item.status === 'needs-trust');
      return { ...job, stage: 'done', pluginResults: results,
        outcome: bad.length ? 'partial-failure' : pendingTrust ? 'needs-action' : 'success',
        error: bad.length ? 'Agent 已更新，部分插件需要修复' : pendingTrust ? '插件已更新，请在原生 /hooks 中审查信任' : undefined };
    }
  }
}
