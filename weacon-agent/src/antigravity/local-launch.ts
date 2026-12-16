import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { AppServerResponseError } from '../app-server-response-error.js';
import { readLocalControl } from '../local-control.js';
import { nativeLaunchBroker, withNativeLaunchRecovery } from '../local-chats/launcher-activation.js';
import type { HookRecord } from '../local-chats/locator.js';
import { LocalControlRejected } from '../local-chats/native-errors.js';
import { startLocalPromptRelay } from '../local-chats/prompt-relay.js';
import { enqueueLocalObservation, homeKey, homeRegistrations } from '../local-chats/store.js';
import { antigravityAnswerHash, antigravityTranscriptPath } from '../local-chats/native-antigravity.js';
import { AcpClient, agyEnvironment, antigravitySystemPrompt, row } from './acp.js';

type ObservationIdentity = Pick<HookRecord, 'provider' | 'providerHome' | 'providerHomeKey' | 'bindingFingerprint' | 'sessionId' | 'cwd' | 'transcriptPath'>;

async function reportObservation(identity: ObservationIdentity, event: string, antigravity?: HookRecord['antigravity']): Promise<void> {
  const currentRegistration = () => homeRegistrations().some((home) => home.provider === identity.provider
    && home.providerHome === identity.providerHome && home.providerHomeKey === identity.providerHomeKey
    && home.bindingFingerprint === identity.bindingFingerprint);
  if (!currentRegistration()) return;
  const eventId = randomUUID();
  const seenAt = Date.now();
  const record: HookRecord = { ...identity, eventId, event, observedAt: new Date(seenAt).toISOString(), antigravity };
  const connection = readLocalControl();
  if (connection && connection.bindingFingerprint !== identity.bindingFingerprint) return;
  if (connection) try {
    const response = await fetch(`${connection.url}/internal/local-chats/observe`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300),
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' }, body: JSON.stringify(record),
    });
    await response.body?.cancel();
    if (response.status === 202 || [400, 403, 409, 422].includes(response.status)) return;
  } catch { /* Unavailable local broker: retain the same observation for retry. */ }
  if (!currentRegistration()) return;
  enqueueLocalObservation(record);
}

async function transcriptOffset(file: string): Promise<number | undefined> {
  try {
    const stat = await fs.lstat(file);
    if (stat.isFile() && await fs.realpath(file) === file) return stat.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
  }
  return undefined;
}

interface NativeAnswer {
  text: string | undefined;
  messageId?: string;
  inMessage: boolean;
}

// ACP v1 may report a runtime failure as a JSON-RPC error after starting a turn.
const preAdmissionErrorCodes = new Set([-32600, -32601, -32602, -32000]);
const receivedStopReasons = new Set(['end_turn', 'max_tokens', 'max_turn_requests']);

export async function launchLocalAntigravityChat(options: { cwd?: string; resume?: string; agentId?: string; scope?: string; teamId?: string; prompt?: string }) {
  if (process.env.WEACON_MANAGED_SESSION === '1' || process.env.WEACON_TASK_CONTEXT_TOKEN || process.env.WEACON_CHAT_ID || process.env.WEACON_TASK_ID) {
    throw new Error('请从用户本地终端启动 Antigravity');
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Antigravity 本地 ACP 启动需要可交互终端处理原生权限请求');
  const control = readLocalControl();
  if (!control?.bindingFingerprint) throw new Error('本机 Weacon Agent 未就绪');
  const scope = options.scope ?? 'personal';
  const agentId = Number(options.agentId);
  const teamId = Number(options.teamId);
  if (!Number.isSafeInteger(agentId) || agentId < 1 || (scope !== 'personal' && scope !== 'team')
    || (scope === 'team' ? !Number.isSafeInteger(teamId) || teamId < 1 : options.teamId !== undefined)) {
    throw new Error('请指定选中的 --agent-id，团队 Agent 还需要 --scope team 和 --team-id');
  }
  const provider = 'antigravity' as const;
  const cwd = await fs.realpath(options.cwd ?? process.cwd());
  const providerHome = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const post = async (endpoint: string, body: Record<string, unknown>) => {
    const response = await fetch(`${control.url}/internal/local-chats/${endpoint}`, { method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const result = row(await response.json());
    if (!response.ok || result.ok !== true) throw new Error(String(result.error ?? 'Weacon 登记或插件不可用'));
    return result;
  };
  await fs.mkdir(providerHome, { recursive: true, mode: 0o700 });
  await post('plugin/config', { provider, providerHome, enabled: true });
  const actualHome = await fs.realpath(providerHome);
  const bootstrap = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'weacon-agy-activation-'));
  const entryReference = path.join(bootstrap, 'entrypoint.json');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const client = new AcpClient(cwd, agyEnvironment(), 'native');
  const interrupted = new AbortController();
  const stop = () => {
    if (interrupted.signal.aborted) return;
    interrupted.abort();
    void client.close();
    terminal.close();
  };
  process.once('SIGINT', stop);
  terminal.once('SIGINT', stop);
  terminal.once('close', stop);
  void client.closed.then(stop);
  let sessionId: string | undefined;
  let answer: NativeAnswer | undefined;
  let relay: Awaited<ReturnType<typeof startLocalPromptRelay>> | undefined;
  let observe: ((event: string, data?: HookRecord['antigravity']) => Promise<void>) | undefined;
  let turn: Promise<void> | undefined;
  let commandInput: AbortController | undefined;
  let draft = '';
  let pendingPermission: Promise<unknown> = Promise.resolve();
  const clearLine = () => {
    terminal.write(null, { ctrl: true, name: 'a' });
    terminal.write(null, { ctrl: true, name: 'k' });
  };
  client.onRequest = async (method, body) => {
    if (method !== 'session/request_permission') throw new Error('当前启动器不支持此 Antigravity ACP 交互');
    const permission = pendingPermission.then(async () => {
      const cancelled = { outcome: { outcome: 'cancelled' } };
      if (!sessionId || body.sessionId !== sessionId || !answer || interrupted.signal.aborted) return cancelled;
      const permissions = Array.isArray(body.options) ? body.options.map(row) : [];
      const title = row(body.toolCall).title;
      clearLine();
      console.log(`\nAntigravity 请求确认 ${String(title ?? '原生操作').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 240)}`);
      const selected = await terminal.question(`${permissions.map((item, index) => `${index + 1}. ${String(item.name).replace(/[\x00-\x1f\x7f]/g, ' ')}`).join('\n')}\n输入序号，回车取消：`, { signal: interrupted.signal });
      const option = selected && permissions[Number(selected) - 1];
      return option && typeof option.optionId === 'string' ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled;
    });
    pendingPermission = permission.catch(() => undefined);
    return permission;
  };
  client.onUpdate = (params) => {
    if (params.sessionId !== sessionId || !answer) return;
    const update = row(params.update);
    if (update.sessionUpdate !== 'agent_message_chunk') {
      if (['agent_thought_chunk', 'user_message_chunk', 'tool_call', 'tool_call_update'].includes(String(update.sessionUpdate))) answer.inMessage = false;
      return;
    }
    const text = row(update.content).text;
    if (typeof text !== 'string' || !text) return;
    const messageId = typeof update.messageId === 'string' ? update.messageId : undefined;
    if (!answer.inMessage || (messageId && messageId !== answer.messageId)) answer.text = '';
    answer.inMessage = true;
    answer.messageId = messageId;
    if (answer.text !== undefined) answer.text = answer.text.length + text.length <= 256 * 1024 ? answer.text + text : undefined;
    process.stdout.write(text);
  };
  try {
    const identity = { bindingFingerprint: control.bindingFingerprint, provider, providerHomeKey: homeKey(provider, providerHome), cwd };
    const agentRef = { scope, agentId, ...(scope === 'team' ? { teamId } : {}) };
    const activation = await withNativeLaunchRecovery({ ...identity, agentRef, prompt: options.prompt, resume: options.resume }, async (recovery) => {
      const resume = recovery.resume;
      if (resume && !antigravityTranscriptPath(actualHome, resume)) throw new Error('无效的 Antigravity 原生会话 ID');
      const info = await client.initialize();
      const capabilities = row(info.agentCapabilities);
      const method = resume ? row(capabilities.sessionCapabilities).resume ? 'session/resume' : 'session/load' : 'session/new';
      const systemContext = antigravitySystemPrompt(capabilities,
        `本地 Weacon Agent 指令入口由宿主在首轮执行前写入 ${JSON.stringify(entryReference)}。请读取该文件中的 entrypoint，` +
        '再读取对应的 AGENTS.md，按其指令处理实际用户输入。');
      const setup = await client.request(method, { cwd, mcpServers: [], ...systemContext, ...(resume ? { sessionId: resume } : {}) }, 60_000);
      const nativeSessionId = typeof setup.sessionId === 'string' ? setup.sessionId : resume;
      const transcriptPath = nativeSessionId && antigravityTranscriptPath(actualHome, nativeSessionId);
      if (!nativeSessionId || !transcriptPath || (resume && resume !== nativeSessionId)) throw new Error('Antigravity 未返回可核验的原生会话');
      const native = { ...identity, sessionId: nativeSessionId, transcriptPath };
      const broker = nativeLaunchBroker(native, interrupted.signal);
      const receipt = await recovery.activate(nativeSessionId, broker, agentRef,
        async (message) => /^(?:y|yes)$/i.test((await terminal.question(`${message}。在当前 Antigravity 会话中重试？[y/N] `, { signal: interrupted.signal })).trim()));
      return { native, receipt };
    });
    interrupted.signal.throwIfAborted();
    sessionId = activation.native.sessionId;
    const { transcriptPath } = activation.native;
    const observation = { ...activation.native, providerHome };
    await fs.writeFile(entryReference, JSON.stringify({ entrypoint: activation.receipt.entrypoint }), { flag: 'wx', mode: 0o600 });
    const report = (event: string, data?: HookRecord['antigravity']) => reportObservation(observation, event, data).catch(() => undefined);
    observe = report;
    await report('SessionStart');
    const sendPrompt = async (input: string, accept?: () => void, authorize?: () => void, admissionSignal?: AbortSignal) => {
      interrupted.signal.throwIfAborted();
      if (turn) throw new Error('Antigravity 正在处理上一条消息');
      if (commandInput) {
        draft = terminal.line;
        clearLine();
        commandInput.abort();
      }
      const current: NativeAnswer = { text: '', inMessage: false };
      const runId = randomUUID();
      turn = (async () => {
        if (accept) {
          const signal = admissionSignal ? AbortSignal.any([interrupted.signal, admissionSignal]) : interrupted.signal;
          const status = await nativeLaunchBroker(activation.native, signal)('status');
          if (status.state !== 'attached' || status.activationId !== activation.receipt.activationId) {
            throw new LocalControlRejected('原有 Weacon Agent 会话已不可用');
          }
        }
        const startOffset = await transcriptOffset(transcriptPath);
        if (startOffset !== undefined) await report('PreInvocation', { kind: 'acp-start', runId, startOffset, launcherPid: process.pid });
        let success = false;
        try {
          interrupted.signal.throwIfAborted();
          if (!client.child.stdin.writable || client.child.exitCode !== null || client.child.signalCode !== null) {
            throw new Error('Antigravity 会话已退出');
          }
          admissionSignal?.throwIfAborted();
          authorize?.();
          answer = current;
          const result = await client.request('session/prompt', { sessionId: activation.native.sessionId, prompt: [{ type: 'text', text: input }] }, 0);
          success = result.stopReason === 'end_turn';
          // Untagged ACP updates can be asynchronous. The response ID ties this result to our prompt.
          if (typeof result.stopReason === 'string' && receivedStopReasons.has(result.stopReason)) {
            try { accept?.(); } catch { /* The native result still applies if its receipt can no longer be sent. */ }
          }
        } catch (error) {
          if (accept && error instanceof AppServerResponseError && preAdmissionErrorCodes.has(error.code ?? 0)) {
            throw new LocalControlRejected('Antigravity 拒绝了当前续聊请求');
          }
          throw error;
        } finally {
          const finalAnswer = success && current.text?.trim();
          const answerHash = finalAnswer ? antigravityAnswerHash(finalAnswer) : undefined;
          await report('Stop', { kind: 'acp-stop', runId, success, ...(answerHash ? { answerHash } : {}) });
        }
      })();
      try { await turn; }
      finally { answer = undefined; turn = undefined; }
    };
    console.log(`Weacon 已登记${activation.receipt.chatUrl ? `：${activation.receipt.chatUrl}` : '，等待原生历史落盘'}。使用 /exit 退出。`);
    if (options.prompt?.trim()) { await sendPrompt(options.prompt); return; }
    const sendInteractive = async (input: string, accept?: () => void, authorize?: () => void, admissionSignal?: AbortSignal) => {
      try { await sendPrompt(input, accept, authorize, admissionSignal); }
      catch (error) {
        if (!interrupted.signal.aborted) console.error(error instanceof Error ? error.message : String(error));
        if (accept) throw error;
      }
    };
    relay = await startLocalPromptRelay(activation.native, sendInteractive);
    while (!interrupted.signal.aborted) {
      if (turn) { await turn.catch(() => undefined); continue; }
      const question = new AbortController();
      commandInput = question;
      let input: string;
      try {
        const response = terminal.question('\nAntigravity › ', { signal: AbortSignal.any([question.signal, interrupted.signal]) });
        if (draft) { terminal.write(draft); draft = ''; }
        input = await response;
      } catch (error) {
        if (question.signal.aborted || interrupted.signal.aborted) continue;
        throw error;
      } finally { commandInput = undefined; }
      if (input.trim() === '/exit') break;
      if (!input.trim()) continue;
      if (turn) { draft = input; continue; }
      await relay.run(() => sendInteractive(input));
    }
  } finally {
    process.removeListener('SIGINT', stop);
    terminal.removeListener('close', stop);
    interrupted.abort();
    terminal.close();
    await Promise.all([relay?.close(), client.close()]);
    await turn?.catch(() => undefined);
    await observe?.('SessionEnd');
    await fs.rm(bootstrap, { recursive: true, force: true }).catch(() => undefined);
  }
}
