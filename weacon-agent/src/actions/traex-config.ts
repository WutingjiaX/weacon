import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';

export interface TraexConfigPreferences {
  model?: string;
  modelProviderId?: string;
  effort?: string;
}

export interface TraexCatalogModel {
  id?: string;
  model?: string;
  modelProviderId?: string | null;
  defaultReasoningEffort?: string;
  isDefault?: boolean;
}

export function nonEmptyTraexString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function readTraexConfigPreferences(traexHome: string): TraexConfigPreferences {
  try {
    const config = parse(fs.readFileSync(path.join(traexHome, 'traecli.toml'), 'utf8'));
    return {
      model: nonEmptyTraexString(config.model),
      modelProviderId: nonEmptyTraexString(config.model_provider),
      effort: nonEmptyTraexString(config.model_reasoning_effort),
    };
  } catch {
    return {};
  }
}

export function resolveTraexComposerDefaults(configured: TraexConfigPreferences, models: TraexCatalogModel[]) {
  const matches = configured.model
    ? models.filter((candidate) => (candidate.model === configured.model || candidate.id === configured.model)
      && (!configured.modelProviderId || candidate.modelProviderId === configured.modelProviderId))
    : [];
  const selected = configured.model
    ? matches.length === 1 ? matches[0] : undefined
    : models.find((model) => model.isDefault === true) ?? models[0];
  const modelProviderId = configured.model
    ? configured.modelProviderId ?? selected?.modelProviderId
    : selected?.modelProviderId;
  return {
    defaultModel: configured.model ?? selected?.model ?? selected?.id,
    defaultEffort: configured.effort ?? selected?.defaultReasoningEffort,
    ...(modelProviderId ? { defaultModelProviderId: modelProviderId } : {}),
  };
}
