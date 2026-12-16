import { MAX_AGENT_FILE_BYTES } from './agent-config-limits.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Command, Option } from 'commander';
import { agentAssetFiles, assetFromBytes } from './agent-assets.js';
import { AgentConfigClient, AgentConfigError, type AgentConfig } from './agent-config-client.js';
import { bundleEntries, bundleFromEntries, mergeAgentBundle, readAgentBundle, safeAgentPath, updateManifestVersion, writeAgentBundle } from './agent-config-files.js';
import { TASK_CONTEXT_PROVIDERS, type TaskContextProvider } from './task-context.js';

interface Options {
  scope?: string; teamId?: string; json?: boolean; from?: string; name?: string; out?: string;
  contentFile?: string; expectedVersion?: string; requestId?: string; prune?: boolean;
  shareToken?: string; mode?: string; id?: string; sourceVersion?: string;
  description?: string;
  botId?: string; botVersion?: string; defaultProvider?: TaskContextProvider;
}
function positive(value: string | undefined, field: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1) throw new AgentConfigError(`${field} 必须是正整数`);
  return result;
}
function target(options: Options, id?: string, allowSelectedTeam = false): Record<string, unknown> {
  const scope = options.scope ?? 'personal';
  if (!['personal', 'team'].includes(scope)) throw new AgentConfigError('--scope 必须是 personal 或 team');
  if (scope === 'personal' && options.teamId !== undefined) throw new AgentConfigError('--team-id 必须与 --scope team 一起使用');
  const teamId = scope === 'team' && (!allowSelectedTeam || options.teamId !== undefined)
    ? positive(options.teamId, '--team-id') : undefined;
  return { scope, ...(teamId !== undefined ? { teamId } : {}), ...(id ? { id: positive(id, 'id') } : {}) };
}
async function content(file?: string): Promise<Buffer> {
  if (!file) throw new AgentConfigError('请指定 --content-file <文件>，或 --content-file - 从 stdin 读取');
  const chunks: Buffer[] = []; let bytes = 0;
  if (file !== '-') {
    if ((await fs.stat(file)).size > MAX_AGENT_FILE_BYTES) throw new AgentConfigError('文件不能超过 10 MiB');
    return fs.readFile(file);
  }
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk); bytes += buffer.length;
    if (bytes > MAX_AGENT_FILE_BYTES) throw new AgentConfigError('stdin 不能超过 10 MiB');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}
function required(value: string | undefined, option: string): string {
  if (!value) throw new AgentConfigError(`缺少 ${option}`); return value;
}
function editable(agent: AgentConfig): void {
  if (agent.readonly && agent.scope === 'team') throw new AgentConfigError('当前账号对该团队 Agent 只有查看权限', 'READ_ONLY');
  if (agent.readonly) throw new AgentConfigError('引用配置只读；请先 fork 创建独立副本', 'READ_ONLY');
}
async function save(client: AgentConfigClient, location: Record<string, unknown>, agent: AgentConfig,
  update: Record<string, unknown>, options: Options): Promise<Record<string, unknown>> {
  editable(agent);
  return client.request({ ...location, operation: 'update', expectedVersion: options.expectedVersion ?? agent.version, ...update });
}
async function execute(operation: string, args: string[], options: Options): Promise<Record<string, unknown>> {
  if (operation === 'update' && options.defaultProvider === undefined && options.description === undefined) {
    throw new AgentConfigError('请指定 --default-provider 或 --description', 'INVALID_ARGUMENT');
  }
  const client = new AgentConfigClient();
  if (operation === 'validate') {
    const { bundle } = await readAgentBundle(required(options.from, '--from'));
    return { ok: true, files: agentAssetFiles(bundle).length + 1, warnings: bundle.agentsMd.length > 16000 ? ['AGENTS.md 超过当前 Bot 注入的 16000 字符限制'] : [] };
  }
  if (operation === 'context') return client.request({ operation });
  if (['diff', 'apply'].includes(operation)) {
    const source = required(options.from, '--from'), { bundle: local, manifest } = await readAgentBundle(source);
    if (operation === 'apply' && !(await fs.stat(source)).isDirectory()) throw new AgentConfigError('apply 需要可更新同步版本的目录；ZIP 请使用 import');
    if (!manifest?.id || !manifest.scope || !manifest.version) throw new AgentConfigError('目录缺少同步身份，请先 pull（同步状态保存在目录旁的 .weacon-agent-sync.json 文件）');
    if ((options.scope && options.scope !== manifest.scope) || (options.teamId && Number(options.teamId) !== manifest.teamId)) {
      throw new AgentConfigError('显式作用域与同步身份不一致');
    }
    const location = { id: manifest.id, scope: manifest.scope, ...(manifest.teamId ? { teamId: manifest.teamId } : {}) };
    const remote = await client.get(location), merged = mergeAgentBundle(remote, local, options.prune);
    const before = bundleEntries(remote), after = bundleEntries(merged.bundle);
    const changes = merged.changes.map((change) => ({ ...change, before: before.has(change.path) ? assetFromBytes(change.path, before.get(change.path)!) : undefined, after: after.has(change.path) ? assetFromBytes(change.path, after.get(change.path)!) : undefined }));
    if (operation === 'diff') return { ok: true, ...location, baselineVersion: manifest.version, version: remote.version,
      conflict: remote.version !== manifest.version, changes };
    editable(remote);
    if (remote.version !== manifest.version) throw new AgentConfigError('远端已修改，请重新 pull 并合并后提交', 'CONFIG_CHANGED', 409);
    if (!changes.length) return { ok: true, agent: remote, changes: [] };
    const result = await client.request({ ...location, operation: 'update', ...merged.bundle, expectedVersion: manifest.version });
    if (result.agent) {
      try { await updateManifestVersion(source, result.agent as AgentConfig); }
      catch { return { ...result, changes, localSyncWarning: '远端已保存，但本地同步身份更新失败；请重新 pull 后继续编辑' }; }
    }
    return { ...result, changes };
  }
  // Only new configurations can use the server-side selection; existing targets stay explicit.
  const creating = operation === 'create' || (operation === 'import' && !options.id && !options.shareToken);
  const location = target(operation === 'import-from-personal' ? { ...options, scope: 'team' } : options, args[0], creating);
  if (['list', 'get', 'usage'].includes(operation)) return client.request({ ...location, operation });
  if (operation === 'import-from-personal') {
    if (options.scope && options.scope !== 'team') throw new AgentConfigError('快照导入的目标必须是团队');
    const sourceId = positive(args[0], 'source id');
    const source = await client.get({ scope: 'personal', id: sourceId });
    return client.request({ operation, scope: 'team', teamId: positive(options.teamId, '--team-id'), sourceId,
      sourceVersion: options.sourceVersion ?? source.version, name: options.name ?? source.name, requestId: options.requestId ?? randomUUID() });
  }
  if (operation === 'create' || operation === 'import') {
    if (options.shareToken) {
      if (options.from || options.id || options.expectedVersion) throw new AgentConfigError('--share-token 不能与 --from、--id 或 --expected-version 同时使用');
      if (location.scope !== 'personal') throw new AgentConfigError('分享链接仅支持导入个人空间；导入团队请用 import-from-personal');
      if (!['symlink', 'snapshot'].includes(options.mode ?? 'snapshot')) throw new AgentConfigError('--mode 必须是 snapshot 或 symlink');
      return client.request({ ...location, operation: 'import', shareToken: options.shareToken, mode: options.mode ?? 'snapshot',
        name: options.name, requestId: options.requestId ?? randomUUID() });
    }
    if (options.mode) throw new AgentConfigError('--mode 仅用于 --share-token 导入');
    const loaded = options.from ? await readAgentBundle(options.from) : { bundle: { agentsMd: '', skills: [] }, manifest: undefined };
    if (operation === 'import' && !options.from) throw new AgentConfigError('导入需要 --from 或 --share-token');
    if (options.id) {
      const destination = target(options, options.id), remote = await client.get(destination);
      return save(client, destination, remote, { ...loaded.bundle, ...(options.name ? { name: options.name } : {}) }, options);
    }
    return client.request({ ...location, operation: 'create', ...loaded.bundle,
      name: required(options.name ?? loaded.manifest?.name, '--name'),
      defaultProvider: options.defaultProvider, description: options.description, requestId: options.requestId ?? randomUUID() });
  }
  const agent = await client.get(location);
  if (operation === 'bind' || operation === 'unbind') {
    const expectedConfigVersion = positive(options.botVersion, '--bot-version');
    return client.request({ ...location, operation, botId: positive(options.botId, '--bot-id'), expectedConfigVersion,
      expectedVersion: options.expectedVersion ?? agent.version });
  }
  if (operation === 'pull' || operation === 'export') {
    const out = required(options.out, '--out'); await writeAgentBundle(out, agent);
    return { ok: true, path: path.resolve(out), id: agent.id, scope: agent.scope, teamId: agent.teamId, version: agent.version };
  }
  if (operation === 'fork') return client.request({ ...target(options), operation: 'create', name: required(options.name, '--name'),
    agentsMd: agent.agentsMd, files: agentAssetFiles(agent), ...(agent.description ? { description: agent.description } : {}), requestId: options.requestId ?? randomUUID() });
  if (['share', 'revoke-share', 'unlink', 'delete'].includes(operation)) {
    return client.request({ ...location, operation, expectedVersion: options.expectedVersion ?? agent.version });
  }
  if (operation === 'rename') return save(client, location, agent, { name: required(options.name, '--name') }, options);
  if (operation === 'update') return save(client, location, agent, { defaultProvider: options.defaultProvider, description: options.description }, options);
  const entries = bundleEntries(agent);
  if (operation === 'files-list') return { ok: true, files: [...entries].map(([name, body]) => ({ path: name, bytes: body.length })), version: agent.version };
  const name = safeAgentPath(required(args[1], 'path'));
  if (operation === 'files-get') {
    if (!entries.has(name)) throw new AgentConfigError(`文件不存在：${name}`, 'NOT_FOUND', 404);
    if (options.out) {
      await fs.writeFile(options.out, entries.get(name)!, { flag: 'wx', mode: 0o600 });
      return { ok: true, path: name, output: path.resolve(options.out), version: agent.version };
    }
    return { ok: true, ...assetFromBytes(name, entries.get(name)!), version: agent.version };
  }
  editable(agent);
  if (operation === 'files-put') entries.set(name, await content(options.contentFile));
  else if (operation === 'files-remove' || operation === 'files-move') {
    if (name === 'AGENTS.md') throw new AgentConfigError('AGENTS.md 必须保留，不能删除或移动');
    if (!entries.has(name)) throw new AgentConfigError(`文件不存在：${name}`, 'NOT_FOUND', 404);
    if (operation === 'files-move') {
      const destination = safeAgentPath(required(args[2], 'destination'));
      if (entries.has(destination)) throw new AgentConfigError(`目标文件已存在：${destination}`);
      entries.set(destination, entries.get(name)!);
    }
    entries.delete(name);
  } else throw new AgentConfigError(`未知操作：${operation}`);
  const bundle = bundleFromEntries(entries);
  return save(client, location, agent, { ...bundle }, options);
}

export function registerAgentConfigCommands(program: Command): void {
  const root = program.command('agent-config').description('管理个人和团队 Agent 配置包')
    .option('--scope <scope>', 'personal 或 team；默认 personal')
    .option('--team-id <id>', '团队 ID；新建团队配置时省略则使用当前用户选中的团队')
    .option('--json', '稳定的机器可读 JSON 输出');
  root.configureOutput({ outputError: (message, write) => {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT', error: message.trim() }));
    else write(message);
  } });
  function command(parent: Command, syntax: string, operation: string, description: string): Command {
    return parent.command(syntax).description(description).action(async (...values: unknown[]) => {
      const cmd = values[values.length - 1] as Command;
      const options = cmd.optsWithGlobals<Options>();
      try { console.log(JSON.stringify(await execute(operation, cmd.args, options), null, options.json ? undefined : 2)); }
      catch (error) {
        const body = { ok: false, code: error instanceof AgentConfigError ? error.code : 'AGENT_CONFIG_ERROR',
          error: error instanceof Error ? error.message : String(error), ...(error instanceof AgentConfigError && error.status ? { status: error.status } : {}) };
        if (options.json) console.log(JSON.stringify(body)); else console.error(body.error);
        process.exitCode = 1;
      }
    });
  }
  const version = (cmd: Command) => cmd.option('--expected-version <version>', '并发控制版本；默认读取当前版本');
  const source = (cmd: Command) => cmd.option('--from <path>', 'Agent 目录或 ZIP');
  const named = (cmd: Command) => cmd.option('--name <name>', 'Agent 名称');
  const idempotent = (cmd: Command) => cmd.option('--request-id <id>', '重试时复用同一请求 ID');
  const defaultProvider = () => new Option('--default-provider <provider>', '新建 Agent 对话使用的默认 AI Agent').choices(TASK_CONTEXT_PROVIDERS);
  command(root, 'context', 'context', '查看操作者和可访问团队');
  command(root, 'list', 'list', '列出配置');
  command(root, 'get <id>', 'get', '读取配置及权限');
  idempotent(named(source(command(root, 'create', 'create', '新建配置')))).addOption(defaultProvider())
    .option('--description <text>', 'Agent 的用途和适合处理的任务');
  version(command(root, 'update <id>', 'update', '修改 Agent 描述或默认 AI Agent')).addOption(defaultProvider())
    .option('--description <text>', 'Agent 的用途和适合处理的任务，空字符串清除描述');
  version(command(root, 'rename <id>', 'rename', '重命名配置').requiredOption('--name <name>', '新名称'));
  version(command(root, 'delete <id>', 'delete', '删除配置；在用配置会被拒绝'));
  command(root, 'usage <id>', 'usage', '查看使用关系');
  for (const action of ['bind', 'unbind']) version(command(root, `${action} <id>`, action,
    action === 'bind' ? '将配置绑定同作用域 Bot' : '解除指定配置与 Bot 的绑定'))
    .requiredOption('--bot-id <id>', 'Bot ID').requiredOption('--bot-version <n>', 'Bot 当前 configVersion，防止覆盖并发设置');
  command(root, 'pull <id>', 'pull', '拉取配置用于编辑').requiredOption('--out <path>', '不存在的输出目录');
  command(root, 'export <id>', 'export', '导出配置').requiredOption('--out <path>', '不存在的目录或 .zip 文件');
  source(command(root, 'diff', 'diff', '预览文件差异与并发冲突')).option('--prune', '预览删除远端独有文件');
  source(command(root, 'apply', 'apply', '原子提交本地配置')).option('--prune', '删除远端独有文件');
  source(command(root, 'validate', 'validate', '本地校验目录或 ZIP，无需连接平台'));
  version(idempotent(named(source(command(root, 'import', 'import', '导入目录、ZIP 或个人分享链接')))))
    .option('--id <id>', '显式覆盖已有配置')
    .option('--share-token <token>', '个人分享凭证').option('--mode <mode>', '分享导入模式 snapshot 或 symlink，默认 snapshot');
  idempotent(named(command(root, 'import-from-personal <sourceId>', 'import-from-personal', '快照导入个人 Agent 到团队')))
    .option('--source-version <version>', '选择的个人来源版本');
  command(root, 'share <id>', 'share', '创建个人分享入口');
  command(root, 'revoke-share <id>', 'revoke-share', '撤销个人分享入口');
  version(command(root, 'unlink <id>', 'unlink', '移除个人导入引用'));
  idempotent(named(command(root, 'fork <id>', 'fork', '创建独立可编辑副本')));
  const files = root.command('files').description('精确操作 Agent 根目录下的任意文件');
  command(files, 'list <id>', 'files-list', '列出文件');
  command(files, 'get <id> <path>', 'files-get', '读取文件').option('--out <file>', '按原始字节保存文件；路径必须不存在');
  version(command(files, 'put <id> <path>', 'files-put', '写入单个文件')).requiredOption('--content-file <file>', '内容文件；- 读取 stdin');
  version(command(files, 'remove <id> <path>', 'files-remove', '删除资产文件'));
  version(command(files, 'move <id> <path> <destination>', 'files-move', '移动资产文件'));
}
