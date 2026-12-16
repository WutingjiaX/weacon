import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { readLocalControl } from '../local-control.js';
import { weaconHome } from '../identity.js';
import { atomicJson, configFile, privateDirectory, readJson, type HomeRegistration } from '../local-chats/store.js';
import { withFileLock } from '../plugin-core/plugin-config.js';
import { agyCommand, agyEnvironment } from './acp.js';

const execute = promisify(execFile);
const NAME = 'weacon-local-terminal';
const PROVIDER = 'antigravity';
const SERVER = fileURLToPath(new URL('../mcp/local-agent-server.js', import.meta.url));
const HOOK = new URL('./local-plugin-hook.js', import.meta.url).href;
const OWNER = 'https://github.com/WutingjiaX/weacon';
const MCP_NAME = 'weacon_local_agent';
const OBSERVER = path.join('scripts', 'observe.mjs');
const OBSERVER_HOOK = 'weacon-observe';
type Action = 'install' | 'status' | 'doctor' | 'uninstall';
interface NativePlugin { name: string; enabled?: boolean; path?: string }
interface Repair { file: string; before?: string; next: string; mode: number }

function nativeEnvironment(): NodeJS.ProcessEnv {
  const env = agyEnvironment();
  delete env.WEACON_MANAGED_SESSION;
  return env;
}

function revokeFile(providerHome: string) {
  const directory = privateDirectory(path.join(weaconHome(), 'plugins'));
  return path.join(directory, `antigravity-${createHash('sha256').update(providerHome).digest('hex').slice(0, 16)}.json`);
}

function revokeOffline(providerHome: string) {
  const registration = readJson<HomeRegistration[]>(configFile())?.find((row) => row.provider === PROVIDER && row.providerHome === providerHome);
  if (registration) atomicJson(revokeFile(providerHome), { managedBy: 'weacon-cli-plugin', version: 1, disabled: true,
    provider: PROVIDER, providerHome, bindingFingerprint: registration.bindingFingerprint });
}

function observerHook(progress = true) {
  const command = { type: 'command', command: './scripts/observe.mjs', timeout: 2 };
  return { SessionStart: [command], Stop: [command],
    ...(progress ? { PreInvocation: [command], PostInvocation: [command] } : {}),
    PreToolUse: [{ matcher: '^(call_mcp_tool|mcp_weacon[-_]local[-_]terminal_weacon_local_agent_(list|start|status|read))$', hooks: [command] }] };
}

function mcpServer(providerHome: string) {
  return { command: process.execPath, args: [SERVER, PROVIDER, providerHome] };
}

function observerSource(moduleUrl: string) {
  return `#!/usr/bin/env node\nawait import(${JSON.stringify(moduleUrl)});\n`;
}

function formatJson(value: unknown) { return `${JSON.stringify(value, null, 2)}\n`; }

export async function writeAntigravityLocalPlugin(directory: string, providerHome: string) {
  const write = (file: string, value: unknown) => fs.writeFile(path.join(directory, file), formatJson(value), { mode: 0o600 });
  await fs.mkdir(path.join(directory, 'scripts'), { recursive: true, mode: 0o700 });
  await Promise.all([
    write('plugin.json', { name: NAME, displayName: 'Weacon Local Terminal', version: '1.0.0', description: 'Weacon local terminal tools', homepage: OWNER }),
    write('hooks.json', { [OBSERVER_HOOK]: observerHook() }),
    write('mcp_config.json', { mcpServers: { [MCP_NAME]: mcpServer(providerHome) } }),
    fs.writeFile(path.join(directory, OBSERVER), observerSource(HOOK), { mode: 0o700 }),
  ]);
}

async function readArtifact(file: string): Promise<string | undefined> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error(`请核对 Antigravity 插件文件 ${path.basename(file)}`);
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function jsonObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Antigravity 插件配置格式无效');
  return parsed as Record<string, unknown>;
}

function managedServer(value: unknown, providerHome: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { command, args, ...other } = value as Record<string, unknown>;
  if (Object.keys(other).length || typeof command !== 'string' || !path.isAbsolute(command)
    || !/^node(?:\.exe)?$/i.test(path.basename(command)) || !Array.isArray(args)) return false;
  const entry = args[0];
  if (typeof entry !== 'string' || !path.isAbsolute(entry)
    || !entry.endsWith(path.sep + path.join('dist', 'mcp', 'local-agent-server.js'))) return false;
  return isDeepStrictEqual(args.slice(1), [PROVIDER, providerHome])
    || isDeepStrictEqual(args.slice(1), ['--provider', PROVIDER, '--provider-home', providerHome]);
}

function managedObserver(source: string) {
  const entry = /^#!\/usr\/bin\/env node\nawait import\(("[^\n]+")\);\n$/u.exec(source)?.[1];
  if (!entry) return false;
  try {
    const filename = fileURLToPath(JSON.parse(entry));
    return filename.endsWith(path.sep + path.join('dist', 'antigravity', 'local-plugin-hook.js'));
  } catch { return false; }
}

async function inspectGeneratedFiles(directory: string, providerHome: string) {
  const repairs: Repair[] = [];
  const changedByUser: string[] = [];
  const mcpFile = path.join(directory, 'mcp_config.json');
  const mcpBefore = await readArtifact(mcpFile);
  const mcp = mcpBefore === undefined ? {} : jsonObject(mcpBefore);
  const servers = mcp.mcpServers as Record<string, unknown> | undefined;
  if (mcpBefore !== undefined && (!servers || !managedServer(servers[MCP_NAME], providerHome))) changedByUser.push('mcp_config.json');
  else if (!isDeepStrictEqual(servers?.[MCP_NAME], mcpServer(providerHome))) {
    repairs.push({ file: mcpFile, before: mcpBefore, next: formatJson({ ...mcp, mcpServers: { ...servers, [MCP_NAME]: mcpServer(providerHome) } }), mode: 0o600 });
  }

  const hookFile = path.join(directory, 'hooks.json');
  const hookBefore = await readArtifact(hookFile);
  if (hookBefore === undefined) {
    repairs.push({ file: hookFile, next: formatJson({ [OBSERVER_HOOK]: observerHook() }), mode: 0o600 });
  } else {
    const hooks = jsonObject(hookBefore);
    if (isDeepStrictEqual(hooks[OBSERVER_HOOK], observerHook(false))) {
      repairs.push({ file: hookFile, before: hookBefore, next: formatJson({ ...hooks, [OBSERVER_HOOK]: observerHook() }), mode: 0o600 });
    } else if (!isDeepStrictEqual(hooks[OBSERVER_HOOK], observerHook())) changedByUser.push('hooks.json');
  }

  const observerFile = path.join(directory, OBSERVER);
  const scripts = await fs.lstat(path.dirname(observerFile)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (scripts && !scripts.isDirectory()) changedByUser.push('scripts');
  else {
    const before = await readArtifact(observerFile);
    if (before !== undefined && !managedObserver(before)) changedByUser.push(OBSERVER);
    else if (before !== observerSource(HOOK)) repairs.push({ file: observerFile, before, next: observerSource(HOOK), mode: 0o700 });
  }
  return { repairs, changedByUser };
}

async function repairGeneratedFile({ file, before, next, mode }: Repair) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, next, { mode, flag: 'wx' });
    if (await readArtifact(file) !== before) throw new Error(`Antigravity 插件文件已变化，请重试 ${path.basename(file)}`);
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

async function configureTerminalObservation(providerHome: string, directory: string | undefined,
  action: Action): Promise<'configured' | 'disabled' | 'install-required' | 'manual'> {
  if (!directory) return 'manual';
  const file = path.join(providerHome, 'settings.json');
  const observer = path.join(directory, OBSERVER);
  // Use the stable installed plugin path. The native CLI invokes the command
  // through its platform shell, and the observer has the Node shebang on Unix.
  if (process.platform === 'win32' && /[%!"\r\n]/.test(observer)) return 'manual';
  const command = process.platform === 'win32' ? `node "${observer}"` : `'${observer.replaceAll("'", "'\\''")}'`;
  const managed = {
    statusLine: { type: 'command', command: `${command} --weacon-status-line`, stack_with_default: true },
    title: { type: 'command', command: `${command} --weacon-title` },
  };
  try {
    const before = await readArtifact(file);
    const settings = before === undefined ? {} : jsonObject(before);
    const keys = ['statusLine', 'title'] as const;
    const owned = keys.flatMap(key => {
      const value = settings[key];
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      const { enabled, ...definition } = value as Record<string, unknown>;
      // Native /statusline and /title commands toggle enabled in-place.
      if ((enabled !== undefined && typeof enabled !== 'boolean') || !isDeepStrictEqual(definition, managed[key])) return [];
      return [{ key, enabled: enabled !== false }];
    });
    if (action === 'uninstall') {
      if (!owned.length) return 'manual';
      for (const { key } of owned) delete settings[key];
    } else {
      if (owned.length) return owned.some(({ enabled }) => enabled) ? 'configured' : 'disabled';
      const vacant = keys.find(key => !Object.hasOwn(settings, key));
      if (!vacant) return 'manual';
      if (action !== 'install') return 'install-required';
      settings[vacant] = managed[vacant];
    }
    await repairGeneratedFile({ file, before, next: formatJson(settings), mode: 0o600 });
    return 'configured';
  } catch {
    // Settings may be customized, read only or maintained by another process.
    // This optional integration never overwrites or blocks the native plugin.
    return 'manual';
  }
}

async function broker<T>(endpoint: string, body?: Record<string, unknown>): Promise<T> {
  const control = readLocalControl();
  if (!control) throw new Error('本机 weacon-agent 不可用');
  const response = await fetch(`${control.url}/internal/local-chats/plugin${endpoint}`, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8_000),
    headers: { authorization: `Bearer ${control.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value = await response.json() as { ok?: boolean; error?: string };
  if (!response.ok || value.ok !== true) throw new Error(String(value.error ?? 'Weacon 插件服务不可用'));
  return value as T;
}

export async function runAntigravityLocalPlugin(action: Action) {
  const providerHome = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const native = async (...args: string[]) => (await execute(agyCommand(), ['plugin', ...args], {
    env: nativeEnvironment(), encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024,
  })).stdout;
  const base = { provider: PROVIDER, providerHome };
  const run = async () => {
    const findInstalled = async () => (JSON.parse(await native('list', '--json')) as NativePlugin[]).find(({ name }) => name === NAME);
    const installed = await findInstalled();
    const directory = installed?.path;
    if (installed) {
      const root = directory && path.isAbsolute(directory) && path.basename(directory) === NAME ? await fs.lstat(directory) : undefined;
      const source = root?.isDirectory() && directory ? await readArtifact(path.join(directory, 'plugin.json')) : undefined;
      const manifest = source && jsonObject(source);
      if (!manifest || manifest.homepage !== OWNER || manifest.name !== NAME) {
        return { ...base, status: 'failed', message: 'Antigravity 已有同名插件，需要先核对来源' };
      }
    }
    if (action === 'uninstall') {
      revokeOffline(providerHome);
      await configureTerminalObservation(providerHome, directory, 'uninstall');
      if (installed) await native('uninstall', NAME);
      await broker('/config', { provider: PROVIDER, providerHome, enabled: false }).catch(() => undefined);
      return { ...base, status: 'uninstalled' };
    }
    const platform = await broker<{ localAgentActivations?: boolean; providers: Array<{ provider: string; providerHome: string; enabled?: boolean }> }>('');
    if (!platform.localAgentActivations) return { ...base, status: 'unsupported', message: '平台未启用本地 Agent 启动登记' };
    if (directory) {
      if (!installed?.enabled) return { ...base, status: 'needs-trust', message: '在 Antigravity 中启用已安装的 Weacon 插件' };
      // Native reinstall replaces the whole plugin directory and can change its
      // authorization. Repair only recognizable Weacon resources in place.
      const { repairs, changedByUser } = await inspectGeneratedFiles(directory, providerHome);
      if (changedByUser.length) return { ...base, status: action === 'install' ? 'failed' : 'installed', message: `已保留用户配置，请核对 ${changedByUser.join('、')}` };
      if (action === 'install') {
        for (const repair of repairs) await repairGeneratedFile(repair);
      } else if (repairs.length) return { ...base, status: 'installed', message: 'Weacon 插件资源需要更新，请重新运行安装命令' };
    }
    if (action === 'install') {
      if (!installed) {
        const staging = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'weacon-agy-plugin-'));
        try {
          await writeAntigravityLocalPlugin(staging, providerHome);
          await native('validate', staging);
          await native('install', staging);
        } finally { await fs.rm(staging, { recursive: true, force: true }); }
      }
      await fs.mkdir(providerHome, { recursive: true, mode: 0o700 });
      await broker('/config', { provider: PROVIDER, providerHome, enabled: true });
      const marker = revokeFile(providerHome);
      const state = readJson<{ managedBy?: string; disabled?: boolean }>(marker);
      if (state?.managedBy === 'weacon-cli-plugin' && state.disabled === true) await fs.rm(marker, { force: true });
    }
    if (!installed && action !== 'install') return { ...base, status: 'not-installed' };
    const current = installed ?? await findInstalled().catch(() => undefined);
    const observation = current?.enabled && current.path && path.isAbsolute(current.path) && path.basename(current.path) === NAME
      ? await configureTerminalObservation(providerHome, current.path, action) : 'manual';
    const completion = observation === 'configured' ? '普通终端重开后可确认完成通知'
      : observation === 'disabled' ? 'Weacon 观察器已关闭。可在 Antigravity 原生终端重新启用对应的状态行或标题以恢复完成通知'
      : observation === 'install-required' ? '重新运行安装命令可启用普通终端完成通知'
      : '普通终端完成通知需在现有状态行或标题命令中接入 Weacon 观察器';
    const registered = action === 'install' || platform.providers.some((row) => row.provider === PROVIDER && row.providerHome === providerHome && row.enabled);
    return { ...base, status: 'installed', message: registered && (installed?.enabled || action === 'install')
      ? `在 Antigravity 新会话中检查 Weacon 工具和原生授权。${completion}` : '请为当前 Antigravity 账户重新运行 Weacon 插件安装' };
  };
  try { return await (action === 'install' || action === 'uninstall' ? withFileLock(revokeFile(providerHome), run) : run()); }
  catch (error) { return { ...base, status: 'failed', message: error instanceof Error ? error.message : String(error) }; }
}
