import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify, type TomlTable } from 'smol-toml';
import { getAgentId } from './identity.js';
import { legacyCodexHome, taskCodexHome } from './actions/provider-homes.js';

export interface PersonalApiModel { id: string; name: string; images: boolean; efforts: string[] }
export interface PersonalApiRuntime {
  apiKey: string; baseUrl: string; model: string; models: PersonalApiModel[]; sessionId: string; effort?: string;
}
interface Binding { providerId: string; version: string; modelId: string }
function chatHome(taskId: string, chatId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(chatId)) throw new Error('个人 API chatId 无效');
  return path.join(taskCodexHome(taskId), 'personal-api', chatId);
}

export function personalApiHome(taskId: string, chatId: string, fallback: string): string {
  return fs.existsSync(path.join(chatHome(taskId, chatId), 'weacon-personal-api.json')) ? chatHome(taskId, chatId) : fallback;
}

/** Native sessions stay in the Task; config and credentials stay per Chat. */
export function preparePersonalApiHome(taskId: string, chatId: string, binding: Binding): string {
  const taskHome = taskCodexHome(taskId);
  const home = chatHome(taskId, chatId);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(home).isSymbolicLink()) throw new Error('个人 API Home 不得软链全局目录');
  const marker = path.join(home, 'weacon-personal-api.json');
  if (fs.existsSync(marker)) {
    const existing = JSON.parse(fs.readFileSync(marker, 'utf8')) as Binding;
    if (existing.providerId !== binding.providerId || existing.version !== binding.version) throw new Error('个人 API 来源变化需要使用摘要新建对话');
  }
  for (const name of ['sessions', 'weacon-subagents', 'skills', 'plugins', 'hooks.json']) {
    const source = path.join(taskHome, name);
    if (['sessions', 'weacon-subagents'].includes(name)) fs.mkdirSync(source, { recursive: true, mode: 0o700 });
    const linked = path.join(home, name);
    if (!fs.existsSync(linked) && fs.existsSync(source)) {
      try { fs.symlinkSync(source, linked); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
  }
  atomicWrite(marker, JSON.stringify(binding));
  return home;
}

/** Called after the idle app-server stops. No API Key is written to disk. */
export function writePersonalApiConfig(home: string, runtime: PersonalApiRuntime): void {
  const source = path.join(legacyCodexHome(), 'config.toml');
  let config: TomlTable;
  try { config = parse(fs.existsSync(source) ? fs.readFileSync(source, 'utf8') : ''); }
  catch { throw new Error('全局 Codex config.toml 无效，请修复后重试'); }
  const catalog = path.join(home, 'model_catalog.json');
  const selected = runtime.models.find((entry) => entry.id === runtime.model);
  if (!selected || runtime.effort && !selected.efforts.includes(runtime.effort)) throw new Error('个人 API 模型或推理档位无效');
  // A global profile must not override this explicitly selected billing source.
  for (const key of ['profile', 'model_reasoning_effort', 'model_context_window', 'model_auto_compact_token_limit', 'service_tier']) delete config[key];
  Object.assign(config, { model: runtime.model, review_model: runtime.model, model_provider: 'litellm', model_catalog_json: catalog,
    model_reasoning_summary: 'none', ...(runtime.effort ? { model_reasoning_effort: runtime.effort } : {}) });
  const providers = config.model_providers;
  config.model_providers = {
    ...(providers && typeof providers === 'object' && !Array.isArray(providers) && !(providers instanceof Date) ? providers as TomlTable : {}),
    litellm: { name: 'LiteLLM Proxy', base_url: runtime.baseUrl, env_key: 'LITELLM_API_KEY',
      wire_api: 'responses', requires_openai_auth: false, supports_websockets: false,
      http_headers: { 'x-pass-extra': JSON.stringify({ session_id: runtime.sessionId }), 'x-model-max-output-tokens': '32000' } },
  };
  atomicWrite(catalog, JSON.stringify({ models: runtime.models.map((model, priority) => ({
    slug: model.id, display_name: model.name, description: 'User configured LiteLLM model',
    default_reasoning_level: model.efforts[0] ?? null,
    supported_reasoning_levels: model.efforts.map((effort) => ({ effort, description: effort })),
    shell_type: 'unified_exec', visibility: 'list', supported_in_api: true, priority,
    base_instructions: 'You are a coding assistant.', supports_reasoning_summaries: false, support_verbosity: false,
    apply_patch_tool_type: 'freeform', truncation_policy: { mode: 'tokens', limit: 10000 },
    supports_parallel_tool_calls: true, experimental_supported_tools: [], input_modalities: model.images ? ['text', 'image'] : ['text'],
  })) }));
  atomicWrite(path.join(home, 'config.toml'), stringify(config));
}

function atomicWrite(file: string, content: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, content, { mode: 0o600 }); fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}

export async function requestPersonalApiConfig(taskId: string, chatId: string,
  config: { actionId: string; binding: Binding }): Promise<PersonalApiRuntime> {
  const url = process.env.WEACON_URL?.replace(/\/+$/, '');
  const auth = process.env.WEACON_AUTH;
  if (!url || !auth) throw new Error('个人 API 需要已绑定平台的 DevBox');
  const response = await fetch(`${url}/api/agents/codex-api-config`, {
    method: 'POST', redirect: 'error',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: getAgentId(), taskId, chatId, actionId: config.actionId, binding: config.binding }),
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json() as Partial<PersonalApiRuntime> & { ok?: boolean; error?: string };
  if (!response.ok || !result.ok || !result.apiKey || !result.baseUrl || !Array.isArray(result.models)
    || result.model !== config.binding.modelId || result.sessionId !== chatId) throw new Error(result.error || '个人 API 配置获取失败');
  return { apiKey: result.apiKey, baseUrl: result.baseUrl, model: result.model, models: result.models, sessionId: result.sessionId };
}
