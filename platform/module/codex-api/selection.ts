import type { ApiBinding, ApiSettings } from './types';
import { apiModelAlias } from './types';

export function apiComposerModels(settings: ApiSettings) {
  return settings.providers.flatMap((provider) => provider.models.filter((model) => model.enabled).map((model) => ({
    id: apiModelAlias({ providerId: provider.id, version: provider.version, modelId: model.id }),
    model: apiModelAlias({ providerId: provider.id, version: provider.version, modelId: model.id }),
    displayName: `${model.name} · 个人 API · ${provider.name}`,
    providerId: provider.id,
    upstreamModelId: model.id,
    images: model.images,
    supportedReasoningEfforts: model.efforts.map((reasoningEffort) => ({ reasoningEffort })),
    defaultReasoningEffort: model.efforts[0] ?? '',
  })));
}

export function bindingForAlias(settings: ApiSettings, alias: string): ApiBinding | undefined {
  for (const provider of settings.providers) for (const model of provider.models) {
    const binding = { providerId: provider.id, version: provider.version, modelId: model.id };
    if (apiModelAlias(binding) === alias) return binding;
  }
  return undefined;
}

export function needsSourceTransfer(current: ApiBinding | undefined, target: ApiBinding | undefined): boolean {
  return current?.providerId !== target?.providerId || current?.version !== target?.version;
}
