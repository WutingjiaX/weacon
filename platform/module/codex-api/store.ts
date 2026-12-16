import 'server-only';
import { randomUUID } from 'node:crypto';
import { executeWeacon, queryOneWeaconRow } from '../rds';
import { codexApiSchemaAvailable } from '../rds/schema';
import { encryptBotSecret } from '../user-bots/credentials';
import { normalizeBaseUrl } from './transport';
import type { ApiBinding, ApiModel, ApiProvider, ApiSettings } from './types';

interface StoredProvider extends ApiProvider { encryptedKey: string }
interface StoredSettings extends Omit<ApiSettings, 'providers'> { providers: StoredProvider[] }
interface Row { enabled: number; revision: number; providers_json: string }

export async function readApiSettings(owner: string): Promise<StoredSettings> {
  if (!await codexApiSchemaAvailable()) return { available: false, enabled: false, revision: 0, providers: [] };
  const row = await queryOneWeaconRow<Row>('SELECT enabled, revision, providers_json FROM weacon_codex_api_settings WHERE owner_sso_id = ?', [owner]);
  return { available: true, enabled: Boolean(row?.enabled), revision: row?.revision ?? 0, providers: row ? JSON.parse(row.providers_json) as StoredProvider[] : [] };
}

export function publicApiSettings(settings: StoredSettings): ApiSettings {
  return { ...settings, providers: settings.providers.map(({ encryptedKey: _key, ...provider }) => provider) };
}

function text(value: unknown, label: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) throw new Error(`${label} 无效`);
  return value.trim();
}

function modelInput(value: unknown): ApiModel {
  if (!value || typeof value !== 'object') throw new Error('模型配置无效');
  const model = value as Record<string, unknown>;
  const efforts = Array.isArray(model.efforts) ? [...new Set(model.efforts)] : [];
  if (efforts.some((entry) => typeof entry !== 'string' || !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(entry))) throw new Error('推理档位无效');
  if (typeof model.enabled !== 'boolean' || typeof model.images !== 'boolean') throw new Error('模型启用状态和图片能力必须为 boolean');
  return { id: text(model.id, 'Model ID'), name: text(model.name, '显示名称'), enabled: model.enabled, images: model.images, efforts: efforts as string[] };
}

async function commit(owner: string, current: StoredSettings): Promise<ApiSettings> {
  if (!current.available) throw new Error('请先应用 migration 061');
  await executeWeacon('INSERT IGNORE INTO weacon_codex_api_settings (owner_sso_id, providers_json) VALUES (?, ?)', [owner, '[]']);
  const changed = await executeWeacon(
    'UPDATE weacon_codex_api_settings SET enabled = ?, revision = revision + 1, providers_json = ? WHERE owner_sso_id = ? AND revision = ?',
    [current.enabled ? 1 : 0, JSON.stringify(current.providers), owner, current.revision],
  );
  if (changed.affectedRows !== 1) throw new Error('配置已被其他页面修改，请刷新后重试');
  return publicApiSettings({ ...current, revision: current.revision + 1 });
}

export function resolveApiModel(settings: StoredSettings, binding: ApiBinding, requireEnabled = true) {
  if (requireEnabled && !settings.enabled) throw new Error('个人 API 模型已关闭，请启用或通过摘要新建原来源对话');
  const provider = settings.providers.find((entry) => entry.id === binding.providerId && entry.version === binding.version);
  const model = provider?.models.find((entry) => entry.id === binding.modelId && entry.enabled);
  if (!provider || !model) throw new Error('个人 API 配置已变更或模型未启用，请重新选择模型');
  return { provider, model };
}

export async function updateApiSettings(owner: string, body: Record<string, unknown>): Promise<ApiSettings> {
  const current = await readApiSettings(owner);
  if (!current.available) throw new Error('请先应用 migration 061');
  if (body.revision !== current.revision) throw new Error('配置版本已变化，请刷新后重试');
  const provider = current.providers.find((entry) => entry.id === body.providerId);
  switch (body.operation) {
    case 'toggle':
      if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须为 boolean');
      if (body.enabled && !current.providers.some((entry) => entry.models.some((model) => model.enabled))) throw new Error('开启前至少需要一个启用模型');
      current.enabled = body.enabled;
      break;
    case 'save': {
      if (body.providerId && !provider) throw new Error('服务商不存在');
      if (!provider && current.providers.length >= 10) throw new Error('最多添加 10 个服务商');
      const apiKey = body.apiKey === '' || body.apiKey === undefined ? undefined : text(body.apiKey, 'API Key', 4096);
      if (!provider && !apiKey) throw new Error('请填写 API Key');
      if (!Array.isArray(body.models) || body.models.length > 30) throw new Error('每个服务商最多添加 30 个模型');
      const models = body.models.map(modelInput);
      if (new Set(models.map((entry) => entry.id)).size !== models.length) throw new Error('Model ID 不能重复');
      const next: StoredProvider = {
        id: provider?.id ?? randomUUID(), name: text(body.name, '服务商名称'),
        baseUrl: normalizeBaseUrl(body.baseUrl), version: randomUUID(),
        encryptedKey: apiKey ? encryptBotSecret(apiKey) : provider!.encryptedKey,
        keySuffix: apiKey ? apiKey.length > 4 ? apiKey.slice(-4) : '****' : provider!.keySuffix, models,
      };
      // Keep existing Chat bindings valid while routing and credentials are unchanged.
      if (provider && !apiKey && provider.baseUrl === next.baseUrl) next.version = provider.version;
      current.providers = [...current.providers.filter((entry) => entry.id !== next.id), next];
      break;
    }
    case 'delete':
      if (!provider) throw new Error('服务商不存在');
      current.providers = current.providers.filter((entry) => entry !== provider);
      break;
    default: throw new Error('不支持的配置操作');
  }
  // Disabling or deleting the last model never leaves a usable paid entry.
  if (!current.providers.some((entry) => entry.models.some((model) => model.enabled))) current.enabled = false;
  return commit(owner, current);
}
