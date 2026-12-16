import { temporaryProviderHome } from '../actions/temporary-chat.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { tasksRoot } from '../identity.js';
import { record, safeId, type Row, type DshModel } from './types.js';

export const DSH_RESOURCE_LIMITS = { maxCountPerTurn: 4, maxBytesPerResource: 10 * 1024 * 1024, acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] };
export function globalDshHome(): string { return path.join(os.homedir(), '.dsh'); }
export function dshHome(taskId: string, chatId: string): string {
  return temporaryProviderHome(taskId, 'dsh') ?? path.join(tasksRoot(), safeId(taskId, 'Task'), 'sessions', 'dsh', 'chats', safeId(chatId, 'Chat'));
}
export function dshMetadata(taskId: string, chatId: string): string {
  return temporaryProviderHome(taskId, 'dsh-metadata') ?? path.join(tasksRoot(), safeId(taskId, 'Task'), 'sessions', 'dsh', 'weacon', safeId(chatId, 'Chat'));
}
export function atomicJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 }); fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}
/** A declarative subset of native patches. Executable YAML is never evaluated by Weacon. */
export function readDshConfig(): Row[] {
  const file = path.join(globalDshHome(), 'cordis.patch.yml');
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('dsh 配置无效：请使用无可执行 tag 的原生 YAML 配置');
  const rows: unknown = doc.toJS({ maxAliasCount: 50 });
  if (!Array.isArray(rows)) throw new Error('dsh cordis.patch.yml 必须是原生 patch 数组');
  const allowed = new Set(['llm-deepseek', 'llm-pi-ai']);
  return rows.map(record).filter((row) => allowed.has(String(row.id))).map((row) => ({ id: row.id, config: record(row.config) }));
}
export function configuredModels(rows: Row[]): DshModel[] {
  const models: DshModel[] = [];
  const add = (provider: string, raw: unknown, native: boolean) => {
    const value = record(raw);
    if (typeof value.id !== 'string' || !value.id) return;
    const input = native ? value.inputModalities : value.input;
    models.push({ id: `dsh:${encodeURIComponent(provider)}:${encodeURIComponent(value.id)}`, model: value.id, provider,
      displayName: `${String(value.name ?? value.id)} (${provider})`, input: Array.isArray(input) ? input.map(String) : ['text'],
      supportedReasoningEfforts: Object.keys(record(value.reasoningEfforts)).map((reasoningEffort) => ({ reasoningEffort })) });
  };
  for (const row of rows) {
    const config = record(row.config);
    if (row.id === 'llm-deepseek' && Array.isArray(config.models)) for (const model of config.models) add('deepseek-official', model, true);
    if (row.id === 'llm-pi-ai') for (const [provider, raw] of Object.entries(record(config.providers))) {
      const models = record(raw).models;
      if (Array.isArray(models)) for (const model of models) add(provider, model, false);
    }
  }
  return models;
}
export function selectDshModel(models: DshModel[], selected?: string): DshModel {
  const model = selected ? models.find((candidate) => candidate.id === selected) : models[0];
  if (!model) throw new Error(selected ? '所选 dsh 模型已不可用，请重新选择' : '请在 dsh 原生配置中声明至少一个模型及其凭据来源');
  return model;
}
export function dshEnvironment(rows: Row[], context: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const keys = new Set(['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'SSH_AUTH_SOCK',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL']);
  for (const row of rows) {
    const config = record(row.config);
    const configs = row.id === 'llm-pi-ai' ? Object.values(record(config.providers)).map(record) : [config];
    for (const value of configs) if (typeof value.apiKeyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value.apiKeyEnv)
      && !value.apiKeyEnv.startsWith('WEACON_')) keys.add(value.apiKeyEnv);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...context };
}
export function writeDshPatch(taskId: string, chatId: string, rows: Row[], systemPrompt: string, skills: string[], control: { socketPath: string; sessionId: string; runtimeRoot: string; clientMessageId?: string }, mcp?: { command: string; args: string[]; env: NodeJS.ProcessEnv }): string {
  const home = dshHome(taskId, chatId);
  const meta = dshMetadata(taskId, chatId);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const patch = path.join(meta, 'weacon.patch.json');
  atomicJson(patch, [...rows,
    { insert: [{ id: 'weacon-control', name: fileURLToPath(new URL('./native-plugin.js', import.meta.url)), inject: ['agents', 'permissionPresets', 'planMode', 'commands', 'systemPrompt'], config: { ...control, systemPrompt } }] },
    ...(mcp ? [{ insert: [{ id: 'weacon-subchat-mcp', name: '@deepseek-ai/dsh-mcp-client', config: {
      serverName: 'weacon-subagent', transport: 'stdio', command: mcp.command, args: mcp.args, env: mcp.env, failOnStartupError: true,
    } }] }] : []),
    ...['session-log-deepseek', 'session-telemetry-otel', 'schedule', 'tool-schedule', 'tool-plugin-manager'].map((id) => ({ id, disabled: true })),
    { id: 'session-persistence-jsonl', config: { root: path.join(home, 'sessions'), compression: 'none' } },
    { id: 'credentials', config: { path: path.join(globalDshHome(), '.credentials.yaml'), dshHome: globalDshHome() } },
    { id: 'sdk-jsonrpc-server', config: { maxTokensAsSuccess: false } },
    // Native provider retains its own ranking and project discovery rules.
    { id: 'skill-filesystem', config: { dshHome: home, customSkillDirs: skills } },
  ]);
  return patch;
}
