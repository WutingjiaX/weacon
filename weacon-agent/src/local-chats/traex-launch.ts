import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { discoverLocalControl } from '../local-control.js';
import { TraexAppServerManager } from '../traex-app-server.js';
import type { PendingAppServerUserInput } from '../app-server-user-input.js';
import { nativeLaunchBroker, withNativeLaunchRecovery } from './launcher-activation.js';
import { homeRegistrations } from './store.js';
import { localAgentToolArguments } from './tool-context.js';

interface Options {
  cwd?: string;
  resume?: string;
  agentId?: string | number;
  scope?: string;
  teamId?: string | number;
  prompt?: string;
}

const nativeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function terminalText(value: unknown): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');
}

/** The exact thread is opened by this host before the Agent activation and the first prompt. */
export async function launchLocalTraexChat(options: Options): Promise<number> {
  if (process.env.WEACON_MANAGED_SESSION === '1' || process.env.WEACON_TASK_CONTEXT_TOKEN) {
    throw new Error('请在本机终端启动 TraeX 对话');
  }
  if (options.resume && !nativeId.test(options.resume)) throw new Error('请指定确切的 TraeX 原生会话 UUID');
  if (options.agentId === undefined && (options.scope || options.teamId)) throw new Error('选择指定 Agent 时请同时提供 Agent ID');
  const local = discoverLocalControl();
  if ('error' in local) throw new Error(`当前无法找到本机 Weacon Agent（${local.error}）`);
  const control = local.state;
  const providerHome = path.resolve(process.env.TRAE_HOME || path.join(os.homedir(), '.trae'));
  const registration = homeRegistrations().find((home) => home.provider === 'traex' && home.providerHome === providerHome
    && home.bindingFingerprint === control.bindingFingerprint);
  if (!registration || await fs.realpath(providerHome) !== registration.realHome) {
    throw new Error('请先为当前 TraeX Home 安装并启用 Weacon 插件');
  }
  const cwd = await fs.realpath(path.resolve(options.cwd ?? process.cwd()));
  if (!(await fs.stat(cwd)).isDirectory()) throw new Error('TraeX 工作目录不可用');
  const explicitAgent = options.agentId === undefined ? undefined : localAgentToolArguments('start', {
    scope: options.scope ?? 'personal', agentId: Number(options.agentId), ...(options.teamId === undefined ? {} : { teamId: Number(options.teamId) }),
  });
  const terminal = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  const prompt = options.prompt ?? await terminal?.question('输入要执行的任务: ');
  if (!prompt?.trim() || prompt.length > 64_000) { terminal?.close(); throw new Error('请提供 1 至 64,000 字符的任务内容'); }
  if (!explicitAgent && !terminal) throw new Error('非交互式启动请明确指定 --agent-id 和可选的 --scope / --team-id');
  let questionTail: Promise<unknown> = Promise.resolve();
  function ask(message: string): Promise<string> {
    if (!terminal) return Promise.reject(new Error('交互问题需要使用本机终端'));
    const next = questionTail.then(() => terminal.question(message));
    questionTail = next.catch(() => undefined);
    return next;
  }
  const manager = new TraexAppServerManager(providerHome, undefined, undefined, {
    cwd,
    approve: async (method, params) => {
      if (!terminal) return false;
      const action = method === 'item/commandExecution/requestApproval' ? '命令执行' : '文件写入';
      const detail = [params.command, params.cwd, params.reason].filter((part) => typeof part === 'string').map(terminalText).join('  ');
      return /^(?:y|yes)$/i.test((await ask(`TraeX 请求${action}${detail ? ` (${detail})` : ''}。同意？[y/N] `)).trim());
    },
  });
  let threadId: string | undefined;
  let unsubscribe: (() => void) | undefined;
  let cancel: () => void = () => {};
  const interrupted = new AbortController();
  const stop = () => {
    interrupted.abort();
    cancel();
    void manager.interruptAllActiveTurns().catch(() => undefined);
  };
  process.once('SIGINT', stop);
  terminal?.once('SIGINT', stop);
  try {
    const identity = { bindingFingerprint: registration.bindingFingerprint, provider: 'traex' as const, providerHomeKey: registration.providerHomeKey, cwd };
    const registrationResult = await withNativeLaunchRecovery({ ...identity, agentRef: explicitAgent, prompt, resume: options.resume }, async (recovery) => {
      const resume = recovery.resume;
      const { thread } = await manager.request<{ thread?: { id?: string; path?: string } }>(
        resume ? 'thread/resume' : 'thread/start', { cwd, persistExtendedHistory: true, ...(resume ? { threadId: resume } : {}) });
      if (!thread?.id || !nativeId.test(thread.id) || (resume && thread.id !== resume) || typeof thread.path !== 'string'
        || !path.isAbsolute(thread.path) || ![providerHome, registration.realHome].some((home) => typeof thread.path === 'string'
          && path.normalize(thread.path).startsWith(path.join(home, 'cli', 'sessions') + path.sep))) {
        throw new Error('TraeX 未提供可校验的持久会话身份');
      }
      threadId = thread.id;
      // Keep lifecycle errors for this exact native thread and preserve provider approval.
      manager.setThreadFullAccess(threadId, false);
      const broker = nativeLaunchBroker({ ...identity, sessionId: threadId, transcriptPath: thread.path }, interrupted.signal);
      let selected = recovery.previousAgent ? localAgentToolArguments('start', recovery.previousAgent) : explicitAgent;
      if (!selected) {
        const result = await broker('list');
        const candidates = Array.isArray(result.agents) ? result.agents.filter((candidate) => candidate?.runnable === true) : [];
        if (!candidates.length) throw new Error('没有可运行的 Weacon Agent');
        candidates.forEach((candidate, i) => process.stderr.write(`${i + 1}. ${terminalText(candidate.name)} (${terminalText(candidate.teamName || '个人')})\n`));
        const index = Number(await ask('选择 Agent 编号: ')) - 1;
        if (!Number.isInteger(index) || !candidates[index]) throw new Error('Agent 选择无效');
        const { scope, agentId, teamId } = candidates[index];
        selected = localAgentToolArguments('start', { scope, agentId, ...(scope === 'team' ? { teamId } : {}) });
      }
      return recovery.activate(threadId, broker, selected, terminal
        ? async (message) => /^(?:y|yes)$/i.test((await ask(`${terminalText(message)}。在当前 TraeX 会话中重试？[y/N] `)).trim()) : undefined);
    });
    const entrypoint = registrationResult.entrypoint;
    interrupted.signal.throwIfAborted();
    process.stderr.write(`Weacon Agent 已登记。TraeX 原生会话 ${threadId}\n`);
    if (typeof registrationResult.chatUrl === 'string') process.stderr.write(terminalText(registrationResult.chatUrl) + '\n');

    const completed = new Promise<number>((resolve, reject) => {
      cancel = () => reject(new Error('已停止本地 TraeX 会话'));
      let streamed = false;
      unsubscribe = manager.subscribe(({ method, params }) => {
        if (params.threadId !== threadId) return;
        if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
          streamed = true;
          process.stdout.write(params.delta);
        } else if (method === 'item/completed' && !streamed) {
          const item = params.item as { type?: string; text?: string } | undefined;
          if (item?.type === 'agentMessage' && typeof item.text === 'string') process.stdout.write(item.text);
        } else if (method === 'item/tool/requestUserInput') {
          const { interaction } = params as { interaction?: PendingAppServerUserInput };
          if (!interaction) return;
          void (async () => {
            const answers: Record<string, string | string[]> = {};
            for (const question of interaction.questions) {
              if (question.isSecret) throw new Error('请在原生 TraeX 中处理此凭据输入');
              const response = await ask(`${terminalText(question.question)} `);
              answers[question.id] = question.multiSelect ? response.split(',').map((part) => part.trim()) : response;
            }
            manager.answerUserInput(interaction.requestId, answers);
          })().catch(reject);
        } else if (method === 'turn/completed') {
          const turn = params.turn as { status?: string; error?: { message?: string } };
          if (turn?.status === 'completed' && !turn.error) { process.stdout.write('\n'); resolve(0); }
          else reject(new Error(terminalText(turn?.error?.message || turn?.status || 'TraeX 没有完成本轮')));
        } else if (method === 'app-server/exited') reject(new Error('原生 TraeX 进程已退出'));
      });
    });
    const turn = manager.request('turn/start', { threadId, cwd, input: [{
      type: 'text',
      text: `本轮使用用户在 Weacon 选定的 Agent。请先读取 Agent 配置入口 ${JSON.stringify(entrypoint)}。配置中的相对资源路径以该文件所在目录为基准。用户要求如下。\n\n${prompt}`,
    }] });
    const [exitCode] = await Promise.all([completed, turn]);
    return exitCode;
  } finally {
    process.removeListener('SIGINT', stop);
    unsubscribe?.();
    terminal?.close();
    await manager.shutdown();
  }
}
