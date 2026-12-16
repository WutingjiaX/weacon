import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Command } from 'commander';
import { discoverLocalControl, readLocalControl } from '../local-control.js';
import { hookSource } from './hook-resource.js';
import { localChatsRoot, privateDirectory } from './store.js';

interface LocalAgentOptions { sessionProof: string; scope?: string; teamId?: string }

const LOCAL_ERRORS: Record<string, string> = {
  LOCAL_AGENT_NOT_RUNNING: '未发现本机 weacon-agent，请查看常驻进程状态',
  LOCAL_CONTROL_ACCESS_DENIED: '当前命令权限无法读取本机 Weacon 连接信息',
  LOCAL_CONTROL_INVALID: '本机 Weacon 连接信息无效，请检查常驻进程',
  LOCAL_NETWORK_DENIED: '当前命令环境拒绝访问本机 Weacon 端口，请使用宿主批准的 Weacon 工具',
  LOCAL_AGENT_UNREACHABLE: '本机 weacon-agent 未回应，请检查常驻进程和本机接入状态',
  LOCAL_AGENT_AUTH_REJECTED: '本机 Weacon 连接凭证已变更，请重试',
};

class LocalConnectionError extends Error {
  constructor(readonly code: string) { super(LOCAL_ERRORS[code]); }
}

async function localRequest(route: string, init: RequestInit = {}): Promise<Response> {
  const discovered = discoverLocalControl();
  if ('error' in discovered) throw new LocalConnectionError(discovered.error);
  const control = discovered.state;
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${control.token}`);
  try {
    const response = await fetch(`${control.url}/internal/local-chats/${route}`, { ...init, headers, redirect: 'error' });
    if (response.status === 401) {
      // Application authorization errors carry a code. A failed broker handshake does not.
      const result = await response.clone().json().catch(() => null) as { code?: unknown } | null;
      if (!result?.code) throw new LocalConnectionError('LOCAL_AGENT_AUTH_REJECTED');
    }
    return response;
  } catch (error) {
    if (error instanceof LocalConnectionError) throw error;
    const cause = (error as Error).cause as NodeJS.ErrnoException | undefined;
    const code = cause?.code ?? (error as NodeJS.ErrnoException).code;
    throw new LocalConnectionError(code === 'EPERM' || code === 'EACCES' ? 'LOCAL_NETWORK_DENIED' : 'LOCAL_AGENT_UNREACHABLE');
  }
}

async function runLocalAgent(operation: string, options: LocalAgentOptions, id?: string): Promise<void> {
  try {
    const { sessionProof, scope, teamId } = options;
    const agentRef = id === undefined ? undefined : { scope, agentId: Number(id), ...(teamId === undefined ? {} : { teamId: Number(teamId) }) };
    const response = await localRequest('agent', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation, sessionProof, agentRef }), signal: AbortSignal.timeout(60_000),
    });
    const result = await response.json() as Record<string, unknown>;
    console.log(JSON.stringify(result));
    if (!response.ok || result.ok !== true) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(JSON.stringify({ ok: false, ...(error instanceof LocalConnectionError ? { code: error.code } : {}), error: message }));
    process.exitCode = 1;
  }
}

export function registerLocalChatCommands(program: Command): void {
  const command = program.command('local-chats').description('local terminal conversation integration');
  command.command('desktop-enter <requestId>').description('enter an authorized Weacon desktop terminal')
    .action(async (requestId: string) => {
      const control = readLocalControl();
      const ticket = process.env.WEACON_DESKTOP_TICKET;
      if (!control || !ticket) throw new Error('本机 Weacon 终端授权不可用');
      await (await import('../desktop/terminal.js')).enterDesktopTerminal(requestId, ticket, control);
    });
  command.command('launch').description('open an explicitly supported native Weacon session')
    .requiredOption('--provider <provider>').option('--cwd <directory>').option('--resume <session>')
    .option('--agent-id <id>').option('--scope <scope>').option('--team-id <id>').option('--prompt <text>')
    .option('--stay-open', 'keep a DeepSeek Harness terminal open for replies from Weacon')
    .action(async (options: { provider: string; cwd?: string; resume?: string; agentId?: string; scope?: string; teamId?: string; prompt?: string; stayOpen?: boolean }) => {
      const { provider, cwd, resume } = options;
      if (options.stayOpen && provider !== 'dsh') throw new Error('--stay-open 只用于 DeepSeek Harness 本地对话');
      if (provider === 'dsh') {
        const { launchLocalDshChat } = await import('../dsh/local-launch.js');
        process.exitCode = await launchLocalDshChat({ cwd, resume, prompt: options.prompt, stayOpen: options.stayOpen });
      } else if (provider === 'antigravity') {
        const { launchLocalAntigravityChat } = await import('../antigravity/local-launch.js');
        await launchLocalAntigravityChat(options);
      } else if (provider === 'traex') {
        const { launchLocalTraexChat } = await import('./traex-launch.js');
        process.exitCode = await launchLocalTraexChat(options);
      } else throw new Error('该 Provider 暂无独立启动入口，请在已安装并授权 Weacon 工具的原生会话中运行');
    });
  const agents = command.command('agent').description('use a Weacon Agent in the current native session');
  agents.command('list').requiredOption('--session-proof <proof>').action((options: LocalAgentOptions) => runLocalAgent('list', options));
  agents.command('start <id>').requiredOption('--scope <scope>').option('--team-id <id>').requiredOption('--session-proof <proof>')
    .action((id: string, options: LocalAgentOptions) => runLocalAgent('start', options, id));
  agents.command('status').requiredOption('--session-proof <proof>').action((options: LocalAgentOptions) => runLocalAgent('status', options));
  command.command('context').requiredOption('--provider <provider>').requiredOption('--session <session>').requiredOption('--provider-home <home>')
    .action(async (options: { provider: string; session: string; providerHome: string }) => {
      const control = readLocalControl();
      if (!control) throw new Error('WEACON_NOT_CONNECTED: run weacon-cli start first');
      const response = await fetch(`${control.url}/internal/local-chats/context`, {
        method: 'POST', headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ provider: options.provider, sessionId: options.session, providerHome: options.providerHome }), signal: AbortSignal.timeout(3000),
      });
      const result = await response.json() as Record<string, unknown>;
      if (!response.ok || result.ok !== true) throw new Error(String(result.error ?? 'local session context unavailable'));
      console.log(JSON.stringify(result));
    });
  command.command('status').action(async () => {
    const response = await localRequest('plugin', { signal: AbortSignal.timeout(8000) });
    const result = await response.json() as Record<string, unknown>;
    delete result.resources;
    console.log(JSON.stringify(result));
  });
  command.command('hook').requiredOption('--provider <provider>').requiredOption('--event <event>').requiredOption('--provider-home <home>')
    .action(async (options: { provider: string; event: string; providerHome: string }) => {
      const root = privateDirectory(localChatsRoot());
      const file = path.join(root, 'runtime-hook.cjs');
      fs.writeFileSync(file, hookSource, { mode: 0o600 });
      const child = spawn(process.execPath, [file, '--provider', options.provider, '--event', options.event, '--provider-home', options.providerHome], { stdio: 'inherit' });
      await new Promise<void>((resolve) => { child.on('error', () => resolve()); child.on('close', () => resolve()); });
    });
}
