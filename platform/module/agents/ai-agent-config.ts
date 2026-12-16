import 'server-only';
import { dispatchAction, getAgent } from './registry';
import { parseDocument, stringify } from 'yaml';

type Provider = 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh';

interface ConfigDefinition {
  key: string;
  label: string;
  path: string;
  format: 'json' | 'toml' | 'yaml';
  secret?: boolean;
}

const PROVIDERS: Record<Provider, {
  files: ConfigDefinition[];
  pluginRoot: string;
  pluginLayout: 'marketplaces' | 'direct';
  skillRoot: string;
}> = {
  dsh: {
    files: [
      { key: 'config', label: '~/.dsh/cordis.patch.yml', path: '~/.dsh/cordis.patch.yml', format: 'yaml' },
      { key: 'credentials', label: '~/.dsh/.credentials.yaml（凭据只写，<stored> 保留原值）', path: '~/.dsh/.credentials.yaml', format: 'yaml', secret: true },
    ],
    pluginRoot: '~/.dsh/plugins', pluginLayout: 'direct', skillRoot: '~/.dsh/skills',
  },
  'claude-code': {
    files: [
      { key: 'claude', label: '~/.claude.json', path: '~/.claude.json', format: 'json' },
      { key: 'settings', label: '~/.claude/settings.json', path: '~/.claude/settings.json', format: 'json' },
    ],
    pluginRoot: '~/.claude/plugins/cache',
    pluginLayout: 'marketplaces',
    skillRoot: '~/.claude/skills',
  },
  codex: {
    files: [
      { key: 'config', label: '~/.codex/config.toml', path: '~/.codex/config.toml', format: 'toml' },
      { key: 'hooks', label: '~/.codex/hooks.json', path: '~/.codex/hooks.json', format: 'json' },
    ],
    pluginRoot: '~/.codex/plugins/cache',
    pluginLayout: 'marketplaces',
    skillRoot: '~/.codex/skills',
  },
  traex: {
    files: [
      { key: 'config', label: '~/.trae/traecli.toml', path: '~/.trae/traecli.toml', format: 'toml' },
    ],
    pluginRoot: '~/.trae/plugins',
    pluginLayout: 'marketplaces',
    skillRoot: '~/.trae/skills',
  },
  pi: {
    files: [
      { key: 'settings', label: '~/.pi/agent/settings.json', path: '~/.pi/agent/settings.json', format: 'json' },
      { key: 'models', label: '~/.pi/agent/models.json', path: '~/.pi/agent/models.json', format: 'json' },
      { key: 'auth', label: '~/.pi/agent/auth.json', path: '~/.pi/agent/auth.json', format: 'json' },
      { key: 'keybindings', label: '~/.pi/agent/keybindings.json', path: '~/.pi/agent/keybindings.json', format: 'json' },
    ],
    pluginRoot: '~/.pi/agent/extensions',
    pluginLayout: 'direct',
    skillRoot: '~/.pi/agent/skills',
  },
};

interface ReadResult {
  exists: boolean;
  kind: 'missing' | 'file' | 'directory';
  content?: string;
  entries?: Array<{ name: string; kind: 'file' | 'directory' | 'symlink' }>;
  truncated?: boolean;
  nextCursor?: string;
}

function providerDefinition(provider: string) {
  const definition = PROVIDERS[provider as Provider];
  if (!definition) throw new Error('不支持的 AI Agent');
  return definition;
}

async function ownedDispatch(ownerSsoId: string, agentId: string, type: 'file-read' | 'file-write' | 'task-chat-send-dsh', payload: object) {
  const agent = await getAgent(agentId);
  if (!agent || agent.owner_sso_id !== ownerSsoId) throw new Error('DevBox 不存在');
  const dispatch = await dispatchAction(agentId, { type, payload });
  const body = (dispatch.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
  if (!dispatch.ok || body.ok !== true) throw new Error(body.error ?? `${type} failed (status ${dispatch.status})`);
  return body.result;
}

async function readPath(ownerSsoId: string, agentId: string, path: string): Promise<ReadResult> {
  return ownedDispatch(ownerSsoId, agentId, 'file-read', { path }) as Promise<ReadResult>;
}

async function listPlugins(
  ownerSsoId: string,
  agentId: string,
  root: string,
  layout: 'marketplaces' | 'direct',
): Promise<string[]> {
  const marketplaces = await readPath(ownerSsoId, agentId, root);
  if (marketplaces.kind !== 'directory') return [];
  if (layout === 'direct') {
    return (marketplaces.entries ?? [])
      .filter((entry) => (entry.kind === 'file' || entry.kind === 'directory' || entry.kind === 'symlink') && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right, 'en'));
  }
  const names = await Promise.all((marketplaces.entries ?? [])
    .filter((entry) => entry.kind === 'directory' && !entry.name.startsWith('.'))
    .map(async (marketplace) => {
      const plugins = await readPath(ownerSsoId, agentId, `${root}/${marketplace.name}`);
      if (plugins.kind !== 'directory') return [];
      return (plugins.entries ?? [])
        .filter((entry) => entry.kind === 'directory' && !entry.name.startsWith('.'))
        .map((plugin) => `${plugin.name}@${marketplace.name}`);
    }));
  return names.flat().sort((left, right) => left.localeCompare(right, 'en'));
}

export async function readAiAgentConfig(ownerSsoId: string, agentId: string, provider: string) {
  const definition = providerDefinition(provider);
  const [files, plugins, skillsResult] = await Promise.all([
    Promise.all(definition.files.map(async (file) => {
      const result = await readPath(ownerSsoId, agentId, file.path);
      if (result.kind !== 'file' && result.kind !== 'missing') throw new Error(`${file.label} 不是文件`);
      return {
        key: file.key,
        secret: file.secret === true,
        label: file.label,
        exists: result.kind === 'file',
        content: file.secret ? maskedDshCredentials(result.content ?? '') : result.kind === 'file' ? result.content ?? '' : file.format === 'json' ? '{}\n' : file.format === 'yaml' ? '[]\n' : '',
      };
    })),
    listPlugins(ownerSsoId, agentId, definition.pluginRoot, definition.pluginLayout),
    readPath(ownerSsoId, agentId, definition.skillRoot),
  ]);
  const skills = skillsResult.kind === 'directory'
    ? (skillsResult.entries ?? [])
      .filter((entry) => (entry.kind === 'directory' || entry.kind === 'symlink') && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right, 'en'))
    : [];
  return { files, plugins, skills };
}

export async function writeAiAgentConfig(
  ownerSsoId: string,
  agentId: string,
  provider: string,
  key: string,
  content: unknown,
) {
  const definition = providerDefinition(provider);
  const file = definition.files.find((item) => item.key === key);
  if (!file) throw new Error('不支持的配置文件');
  if (typeof content !== 'string') throw new Error('配置内容必须是字符串');
  if (file.format === 'json') {
    try { JSON.parse(content); } catch (error) {
      throw new Error(`JSON 格式错误：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (file.format === 'yaml') {
    const parsed = safeYaml(content);
    if (file.secret) {
      const values = parsed as Record<string, unknown>;
      const refs: Record<string, string> = Object.create(null) as Record<string, string>;
      if (!values || typeof values !== 'object' || Array.isArray(values) || !values.refs || typeof values.refs !== 'object' || Array.isArray(values.refs)) throw new Error('YAML 格式错误：凭据需要 refs 映射');
      for (const [key, value] of Object.entries(values.refs as Record<string, unknown>)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') throw new Error('YAML 格式错误：凭据名必须为环境引用名，值必须为字符串');
        if (value === '<stored>') {
          continue;
        } else refs[key] = value;
      }
      await ownedDispatch(ownerSsoId, agentId, 'task-chat-send-dsh', { operation: 'credentials-update', updates: refs });
      return { key, saved: true };
    } else if (!Array.isArray(parsed)) throw new Error('YAML 格式错误：dsh 配置必须是 patch 数组');
  }
  await ownedDispatch(ownerSsoId, agentId, 'file-write', { path: file.path, content });
  return { key, saved: true };
}

function safeYaml(text: string): unknown {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('YAML 格式错误：不支持可执行 tag 或重复键');
  return doc.toJS({ maxAliasCount: 50 });
}
function maskedDshCredentials(text: string): string {
  const document = safeYaml(text || '{}') as Record<string, unknown>;
  const refs = document?.refs && typeof document.refs === 'object' ? document.refs as Record<string, unknown> : {};
  return stringify({ version: 1, refs: Object.fromEntries(Object.keys(refs).map(key => [key, '<stored>'])) });
}
