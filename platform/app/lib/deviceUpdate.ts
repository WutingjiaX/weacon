import type { DeviceUpdate, UpdateStage } from '@/module/agents/update-flow';

export const updateStageLabel: Record<UpdateStage, string> = {
  'updating-agent': '正在检查 Codex 并更新 Agent',
  reconnecting: '等待目标版本 Agent 重新建联',
  'updating-plugin': '正在更新已安装的 Weacon Plugin',
  verifying: '正在检查插件生效状态',
  done: 'Agent 与 Weacon Plugin 更新完成',
  failed: '开发机更新失败',
  unknown: '更新结果尚未确认',
};

export function isUpdatePending(update?: DeviceUpdate | null) {
  return Boolean(update && !['done', 'failed', 'unknown'].includes(update.stage));
}

export function updateFeedback(update: DeviceUpdate) {
  const type = update.stage === 'failed' ? 'error'
    : update.stage === 'done' && update.outcome === 'success' ? 'success' : 'warning';
  const details = update.pluginResults?.filter(item => item.status !== 'ready')
    .map(item => `${item.provider} (${item.providerHome}): ${item.message || item.status}`).join('；');
  const content = update.error || (type === 'success'
    ? `Agent ${update.targetVersion} 与 Weacon Plugin 更新完成`
    : updateStageLabel[update.stage]);
  const agentResult = update.agentResult as { codexVersion?: unknown; codexNotInstalled?: unknown } | undefined;
  const codex = update.stage === 'done' && (typeof agentResult?.codexVersion === 'string'
    ? `Codex app-server ${agentResult.codexVersion} 已验证`
    : agentResult?.codexNotInstalled === true ? '未检测到 Codex，已跳过更新' : undefined);
  return { type, content: [content, codex, details].filter(Boolean).join('；') } as const;
}
