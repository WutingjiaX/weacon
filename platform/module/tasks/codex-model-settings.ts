/** Codex model selection policy. Kept independent of other providers. */
export function resolveCodexModelSelection(models: unknown[], args: Record<string, unknown> = {}) {
  const requestedModel = typeof args.model === 'string' ? args.model : '';
  const selected = models.find((value) => {
    if (!value || typeof value !== 'object') return false;
    const model = value as Record<string, unknown>;
    return model.model === requestedModel || model.id === requestedModel;
  }) as Record<string, unknown> | undefined;
  if (!requestedModel || !selected) throw new Error('unsupported Codex model: ' + requestedModel);
  const efforts = Array.isArray(selected.supportedReasoningEfforts)
    ? selected.supportedReasoningEfforts.flatMap((value) => {
        if (!value || typeof value !== 'object') return [];
        const effort = (value as Record<string, unknown>).reasoningEffort;
        return typeof effort === 'string' && effort ? [effort] : [];
      })
    : [];
  const defaultEffort = typeof selected.defaultReasoningEffort === 'string'
    && efforts.includes(selected.defaultReasoningEffort) ? selected.defaultReasoningEffort : '';
  if (args.effort !== undefined && typeof args.effort !== 'string') throw new Error('invalid Codex reasoning effort');
  const effort = typeof args.effort === 'string' ? args.effort : defaultEffort;
  if (effort && !efforts.includes(effort)) throw new Error('unsupported Codex reasoning effort: ' + effort);
  return { model: String(selected.model || selected.id), effort };
}
