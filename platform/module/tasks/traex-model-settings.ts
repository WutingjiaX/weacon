/** TraeX model selection policy. Kept independent of other providers. */
export function resolveTraeXModelSelection(models: unknown[], args: Record<string, unknown> = {}) {
  const requestedModel = typeof args.model === 'string' ? args.model.trim() : '';
  if (!requestedModel) throw new Error('请选择 TraeX 模型');
  const requestedProviderId = args.modelProviderId;
  if (requestedProviderId !== undefined && (typeof requestedProviderId !== 'string' || !requestedProviderId.trim())) {
    throw new Error('请选择有效的 TraeX 模型供应商');
  }
  const candidates = models
    .filter((value): value is Record<string, unknown> => Boolean(value && typeof value === 'object'))
    .filter((entry) => entry.model === requestedModel || entry.id === requestedModel);
  if (candidates.length && candidates.every((entry) => entry.modelProviderId === undefined)) {
    throw new Error('请先更新该开发机的 weacon-agent，再切换 TraeX 模型');
  }
  const matches = candidates.filter((entry) => requestedProviderId === undefined || entry.modelProviderId === requestedProviderId);
  const routes = new Set(matches.map((entry) => JSON.stringify([entry.model || entry.id, entry.modelProviderId ?? null])));
  if (routes.size > 1) throw new Error('存在同名 TraeX 模型，请选择对应供应商');
  const selected = matches[0];
  if (!selected) throw new Error('unsupported TraeX model: ' + requestedModel);
  if (typeof selected.modelProviderId !== 'string' || !selected.modelProviderId) {
    throw new Error('无法确认该 TraeX 模型的供应商，请重新选择模型');
  }
  const efforts = Array.isArray(selected.supportedReasoningEfforts)
    ? selected.supportedReasoningEfforts.flatMap((value) => {
        if (!value || typeof value !== 'object') return [];
        const effort = (value as Record<string, unknown>).reasoningEffort;
        return typeof effort === 'string' && effort ? [effort] : [];
      })
    : [];
  const defaultEffort = typeof selected.defaultReasoningEffort === 'string'
    && efforts.includes(selected.defaultReasoningEffort) ? selected.defaultReasoningEffort : '';
  if (args.effort !== undefined && typeof args.effort !== 'string') throw new Error('invalid TraeX reasoning effort');
  const effort = typeof args.effort === 'string' ? args.effort : defaultEffort;
  if (effort && !efforts.includes(effort)) throw new Error('unsupported TraeX reasoning effort: ' + effort);
  return { model: String(selected.model || selected.id), effort, modelProviderId: selected.modelProviderId };
}
