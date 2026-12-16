/** Only save values advertised by the CLI or current native session; empty is not a reset. */
export function resolveAntigravityModelSelection(models: unknown[], args: Record<string, unknown> = {}) {
  const selected = models.find(value => value && typeof value === 'object'
    && (value as Record<string, unknown>).id === args.model) as Record<string, unknown> | undefined;
  if (!selected || typeof selected.id !== 'string') throw new Error('Antigravity 模型已不可用');
  if (args.effort !== undefined && typeof args.effort !== 'string') throw new Error('Antigravity 推理强度无效');
  const effort = typeof args.effort === 'string' ? args.effort : '';
  const efforts = Array.isArray(selected.supportedReasoningEfforts)
    ? selected.supportedReasoningEfforts.flatMap(value => {
      if (!value || typeof value !== 'object') return [];
      const native = (value as Record<string, unknown>).reasoningEffort;
      return typeof native === 'string' ? [native] : [];
    }) : [];
  if (efforts.length ? !efforts.includes(effort) : effort !== '') throw new Error('请选择 Antigravity 原生支持的推理强度');
  return { model: selected.id, effort };
}
