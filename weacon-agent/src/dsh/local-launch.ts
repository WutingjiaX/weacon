import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readLocalControl } from '../local-control.js';
import { localDshHeader, locateLocalDshFile } from '../local-chats/native-dsh.js';
import { LocalControlRejected } from '../local-chats/native-errors.js';
import { startLocalPromptRelay } from '../local-chats/prompt-relay.js';
import { homeRegistrations, localChatsRoot, privateDirectory, readJson } from '../local-chats/store.js';
import type { LocalDshActivation } from './local-weacon-plugin.js';
import { dshRuntime } from './runtime.js';
import { record, safeId } from './types.js';

async function localPrompt(argument: string | undefined): Promise<string> {
  if (argument !== undefined) {
    if (!argument.trim() || Buffer.byteLength(argument) > 1024 * 1024) throw new Error('DeepSeek Harness 任务需要输入有效文本');
    return argument;
  }
  process.stderr.write('请输入 DeepSeek Harness 任务，输入完成后按 Ctrl+D 提交。\n');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 1024 * 1024) throw new Error('DeepSeek Harness 任务内容过长');
    chunks.push(bytes);
  }
  const prompt = Buffer.concat(chunks).toString('utf8');
  if (!prompt.trim()) throw new Error('DeepSeek Harness 任务需要输入有效文本');
  return prompt;
}

interface DshLocalOptions { cwd?: string; resume?: string; prompt?: string; stayOpen?: boolean }

async function writeLocalPatch(file: string, home: string, config: Record<string, unknown> = {}) {
  await fs.writeFile(file, JSON.stringify([
    { insert: [{ id: 'weacon-local-agent', name: fileURLToPath(new URL('./local-weacon-plugin.js', import.meta.url)), inject: ['tools', 'systemPrompt'], config: { providerHome: home, ...config } }] },
    { id: 'session-persistence-jsonl', config: { root: path.join(home, 'sessions'), compression: 'none' } },
  ]), { flag: 'wx', mode: 0o600 });
}

function stopNative(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return;
  try { process.platform === 'win32' ? child.kill(signal) : process.kill(-child.pid, signal); }
  catch { /* The native process group has already exited. */ }
}

async function nativeRound(node: string, bin: string, patch: string, cwd: string, env: NodeJS.ProcessEnv,
  prompt: string, signal: AbortSignal, resume?: string, onAccepted?: () => void) {
  signal.throwIfAborted();
  if (!prompt.trim() || Buffer.byteLength(prompt) > 1024 * 1024) throw new Error('DeepSeek Harness 任务需要输入有效文本');
  const spawnRejected = (error: unknown) => new LocalControlRejected('DeepSeek Harness 原生进程无法启动，消息尚未发送', { cause: error });
  let child;
  try {
    child = spawn(node, [bin, 'headless', '--patch', patch, '--json', ...(resume ? ['--session-id', resume] : []), '-'], {
      cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'inherit'],
    });
  } catch (error) { throw spawnRejected(error); }
  let sessionId: string | undefined;
  let turnStarted = false;
  let spawnError: Error | undefined;
  let protocolError: Error | undefined;
  let nativeError: string | undefined;
  let nextStep = false;
  let printedText = '';
  let truncatedText: string[] | undefined;
  let force: NodeJS.Timeout | undefined;
  const stop = () => {
    stopNative(child, 'SIGTERM');
    force ??= setTimeout(() => stopNative(child, 'SIGKILL'), 3_000);
    force.unref();
  };
  signal.addEventListener('abort', stop, { once: true });
  const result = new Promise<number>((resolve) => {
    child.once('error', error => {
      // A failed spawn has no PID. Errors after a child starts cannot prove
      // that the native process did not consume its prompt.
      if (child.pid === undefined) spawnError = error;
      else protocolError = error;
    });
    child.once('close', code => resolve(code ?? 1));
  });
  const output = createInterface({ input: child.stdout });
  output.on('line', line => {
    // In JSON mode native status/result frames are separate from human output.
    try {
      const event = record(JSON.parse(line));
      if (event.type === 'session') {
        const id = safeId(event.sessionId, 'session ID');
        if (id.length < 8 || event.cwd !== cwd || (resume && id !== resume) || (sessionId && sessionId !== id)) {
          throw new Error('DeepSeek Harness 未返回匹配的原生会话');
        }
        sessionId = id;
      } else if (event.type === 'status' && event.phase === 'turn_start' && !turnStarted) {
        if (!sessionId) throw new Error('DeepSeek Harness 原生轮次缺少会话身份');
        turnStarted = true;
        try { onAccepted?.(); }
        catch { /* A disconnected caller cannot undo the already started native round. */ }
      } else if (event.type === 'status' && event.phase === 'step_start') {
        nextStep = true;
      } else if (event.type === 'text') {
        if (nextStep) {
          // A later text block makes the previous step intermediate. Its
          // available text still belongs in the terminal's progress output.
          if (truncatedText?.length) process.stdout.write(`${truncatedText.join('\n')}\n`);
          printedText = '';
          truncatedText = undefined;
          nextStep = false;
        }
        // The JSON projection caps individual frames. Delay truncated blocks
        // so the native final can supply the full answer without repeating them.
        if (event.truncated === true) truncatedText ??= [];
        if (typeof event.text === 'string') {
          if (truncatedText) truncatedText.push(event.text);
          else {
            printedText += event.text;
            process.stdout.write(`${event.text}\n`);
          }
        }
      } else if (event.type === 'final') {
        if (event.sessionId !== sessionId || typeof event.text !== 'string') {
          throw new Error('DeepSeek Harness 原生结果与会话不一致');
        }
        if (truncatedText || !printedText) {
          const remainder = event.text.startsWith(printedText) ? event.text.slice(printedText.length) : event.text;
          if (remainder) process.stdout.write(`${remainder}\n`);
          truncatedText = undefined;
        }
      } else if (event.type === 'error' && typeof event.message === 'string') nativeError = event.message.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 500);
    } catch (error) {
      protocolError = error instanceof Error ? error : new Error('DeepSeek Harness 原生输出格式无效');
      stop();
    }
  });
  child.stdin.on('error', error => {
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') { protocolError = error; stop(); }
  });
  child.stdin.end(prompt);
  const code = await result.finally(() => {
    if (force) clearTimeout(force);
    signal.removeEventListener('abort', stop);
    output.close();
    stopNative(child, 'SIGKILL');
  });
  if (spawnError) throw spawnRejected(spawnError);
  signal.throwIfAborted();
  if (protocolError) throw new Error('DeepSeek Harness 无法验证原生轮次', { cause: protocolError });
  if (truncatedText?.length) process.stdout.write(`${truncatedText.join('\n')}\n`);
  if (code !== 0 && nativeError) process.stderr.write(`DeepSeek Harness: ${nativeError}\n`);
  return { code, sessionId, turnStarted };
}

async function nativeSessionFile(home: string, cwd: string, sessionId: string) {
  const transcriptPath = locateLocalDshFile(sessionId, home);
  if (!transcriptPath) throw new Error('DeepSeek Harness 原生会话尚未落盘');
  const handle = await fs.open(transcriptPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const end = buffer.indexOf(10);
    if (end < 1 || end >= bytesRead || localDshHeader(JSON.parse(buffer.toString('utf8', 0, end)), sessionId).cwd !== cwd) {
      throw new Error('DeepSeek Harness 原生会话和工作目录不匹配');
    }
    const { dev, ino } = await handle.stat();
    const current = await fs.lstat(transcriptPath);
    if (!current.isFile() || current.dev !== dev || current.ino !== ino || await fs.realpath(transcriptPath) !== transcriptPath) {
      throw new Error('DeepSeek Harness 原生会话文件已更换');
    }
    return { transcriptPath, dev, ino };
  } finally { await handle.close(); }
}

async function launchDshWithRelay(options: DshLocalOptions, node: string, bin: string, directory: string, cwd: string, home: string,
  env: NodeJS.ProcessEnv, bindingFingerprint: string, resume?: string): Promise<number> {
  const homeRegistration = homeRegistrations().find(row => row.provider === 'dsh' && row.providerHome === home
    && row.bindingFingerprint === bindingFingerprint);
  if (!homeRegistration || await fs.realpath(home) !== homeRegistration.realHome) throw new Error('DeepSeek Harness 本地接入已变更');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const interrupted = new AbortController();
  const stop = () => interrupted.abort();
  terminal.once('close', stop);
  terminal.once('SIGINT', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const receiptPath = path.join(directory, 'activation.json');
  const firstPatch = path.join(directory, 'first.json');
  let relay: Awaited<ReturnType<typeof startLocalPromptRelay>> | undefined;
  try {
    const prompt = options.prompt ?? await terminal.question('输入首条 DeepSeek Harness 任务，回车提交。\nDeepSeek Harness › ', { signal: interrupted.signal });
    await writeLocalPatch(firstPatch, home, { activationReceiptPath: receiptPath });
    const first = await nativeRound(node, bin, firstPatch, cwd, env, prompt, interrupted.signal, resume);
    if (first.code !== 0) return first.code;
    const activation = readJson<LocalDshActivation>(receiptPath);
    const sessionId = first.sessionId;
    if (!sessionId || activation?.sessionId !== sessionId || typeof activation.activationId !== 'string' || !activation.activationId
      || typeof activation.entrypoint !== 'string' || !path.isAbsolute(activation.entrypoint)) {
      throw new Error('当前原生会话未完成 Weacon Agent 登记，无法开启跨端续聊');
    }
    const source = await nativeSessionFile(homeRegistration.realHome, cwd, sessionId);
    const identity = { provider: 'dsh' as const, bindingFingerprint, providerHomeKey: homeRegistration.providerHomeKey, sessionId };
    const check = async (operation: 'status' | 'read', signal = interrupted.signal) => {
      signal.throwIfAborted();
      const control = readLocalControl();
      if (!control || control.bindingFingerprint !== bindingFingerprint || await fs.realpath(home) !== homeRegistration.realHome
        || !homeRegistrations().some(row => row.provider === 'dsh' && row.providerHome === home
          && row.providerHomeKey === identity.providerHomeKey && row.bindingFingerprint === bindingFingerprint)) {
        throw new Error('DeepSeek Harness 本地接入已变更');
      }
      const encoded = Buffer.from(JSON.stringify({ ...identity, cwd, transcriptPath: source.transcriptPath, issuedAt: Date.now() })).toString('base64url');
      const signature = createHmac('sha256', control.token).update(encoded).digest('base64url');
      const response = await fetch(`${control.url}/internal/local-chats/agent`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ operation, sessionProof: `${encoded}.${signature}`,
          ...(operation === 'read' ? { resource: { path: 'AGENTS.md' } } : {}) }),
      });
      const value = record(await response.json());
      if (!response.ok || value.ok !== true) throw new Error('当前 Weacon Agent 已不可用，请在原终端重新开始');
      return value;
    };
    let status = await check('status');
    for (let remaining = 5; status.state === 'pending_native' && remaining > 0; remaining--) {
      await delay(1000, undefined, { signal: interrupted.signal });
      status = await check('status');
    }
    const confirmed = (value: Record<string, unknown>) => value.state === 'attached' && value.activationId === activation.activationId;
    if (!confirmed(status)) throw new Error('当前原生会话尚未关联到平台，无法开启跨端续聊');
    const followupPatch = path.join(directory, 'continue.json');
    await writeLocalPatch(followupPatch, home, { resumeActivation: activation });
    const followup = async (text: string, admission?: { signal: AbortSignal; authorize: () => void; accept: () => void }) => {
      const signal = admission ? AbortSignal.any([interrupted.signal, admission.signal]) : interrupted.signal;
      if (!confirmed(await check('status', signal))) throw new Error('原有 Weacon Agent 会话已不可用');
      await check('read', signal);
      if (!(await fs.lstat(activation.entrypoint)).isFile()) throw new Error('原有 Weacon Agent 配置入口已不可用');
      const current = await nativeSessionFile(homeRegistration.realHome, cwd, sessionId);
      if (current.transcriptPath !== source.transcriptPath || current.dev !== source.dev || current.ino !== source.ino) {
        throw new Error('DeepSeek Harness 原生会话文件已更换');
      }
      signal.throwIfAborted();
      admission?.authorize();
      const round = await nativeRound(node, bin, followupPatch, cwd, env, text, interrupted.signal, sessionId, admission?.accept);
      if (round.code !== 0 || round.sessionId !== sessionId || !round.turnStarted) {
        throw new Error('DeepSeek Harness 未能完成原生续聊，请在本机核对');
      }
    };
    relay = await startLocalPromptRelay(identity, async (text, accept, authorize, admissionSignal) => {
      let authorized = false;
      try { await followup(text, { signal: admissionSignal, authorize: () => { authorize(); authorized = true; }, accept }); }
      catch (error) {
        if (authorized && !interrupted.signal.aborted) process.stderr.write('DeepSeek Harness 未能完成来自 Weacon 的续聊，请在此终端核对。\n');
        throw error;
      }
    });
    process.stderr.write(`已启用原生会话 ${sessionId} 的 Weacon 续聊。保持此终端开启，输入 /exit 退出。\n`);
    while (!interrupted.signal.aborted) {
      const text = (await terminal.question('DeepSeek Harness › ', { signal: interrupted.signal })).trim();
      if (text === '/exit') break;
      if (!text) continue;
      try { await relay.run(() => followup(text)); }
      catch (error) { if (!interrupted.signal.aborted) process.stderr.write(`${error instanceof Error ? error.message : 'DeepSeek Harness 续聊失败'}\n`); }
    }
    return 0;
  } catch (error) {
    if (interrupted.signal.aborted) return 0;
    throw error;
  } finally {
    stop();
    terminal.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await relay?.close();
  }
}

/** Start the published native DSH headless profile through an isolated Weacon overlay. */
export async function launchLocalDshChat(options: DshLocalOptions = {}): Promise<number> {
  if (process.env.WEACON_MANAGED_SESSION === '1' || process.env.WEACON_TASK_CONTEXT_TOKEN
    || process.env.WEACON_CHAT_ID || process.env.WEACON_TASK_ID) {
    throw new Error('请从用户本地终端启动 DeepSeek Harness');
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('DeepSeek Harness 本地入口需要交互终端');
  const control = readLocalControl();
  if (!control?.bindingFingerprint) throw new Error('请先启动并绑定 weacon-agent');
  const runtime = dshRuntime();
  const bin = path.join(runtime.root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  await fs.access(bin);
  const cwd = await fs.realpath(options.cwd ?? process.cwd());
  if (!(await fs.stat(cwd)).isDirectory()) throw new Error('DeepSeek Harness 工作目录无效');
  const home = path.resolve(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'));
  const resume = options.resume === undefined ? undefined : safeId(options.resume, 'resume session ID');
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  if (resume && !locateLocalDshFile(resume, await fs.realpath(home))) throw new Error('当前 DeepSeek Harness 本地入口仅可恢复已持久化的原生 V4 JSONL 会话');
  const directory = await fs.mkdtemp(path.join(privateDirectory(path.join(localChatsRoot(), 'dsh-launches')), 'launch-'));
  try {
    const response = await fetch(`${control.url}/internal/local-chats/plugin/config`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'dsh', providerHome: home, enabled: true }),
    });
    const result = await response.json() as { ok?: boolean; error?: string };
    if (!response.ok || result.ok !== true) throw new Error(result.error ?? '当前平台未启用 DeepSeek Harness 本地会话');
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('WEACON_'))), DSH_HOME: home };
    if (options.stayOpen) return await launchDshWithRelay(options, runtime.node, bin, directory, cwd, home, env, control.bindingFingerprint, resume);
    const patch = path.join(directory, 'weacon-local.json');
    await writeLocalPatch(patch, home);
    const prompt = await localPrompt(options.prompt);
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(runtime.node, [bin, 'headless', '--patch', patch, ...(resume ? ['--session-id', resume] : []), '-'], {
        cwd, env, stdio: ['pipe', 'inherit', 'inherit'],
      });
      child.once('error', reject);
      child.once('exit', code => resolve(code ?? 1));
      child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') reject(error); });
      child.stdin.end(prompt);
    });
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
