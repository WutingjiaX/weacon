import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { getAgentId, tasksRoot } from '../identity.js';
import { withTerminalTaskLock } from '../terminal-task-lock.js';
import { readTaskWorktreeRepos, taskRepoDirectory, taskWorktreeRoot } from '../task-worktree-layout.js';
import { gitBranch } from '../local-chats/git-branch.js';
import { isUnder, resolveLocator, type HookRecord } from '../local-chats/locator.js';
import { atomicJson, fingerprint, homeRegistrations, localChatsRoot, privateDirectory, readJson, type LocalLocator } from '../local-chats/store.js';
import { assertNativeSessionAvailable } from './occupancy.js';
import { runPlugin } from '../plugin-core/plugin-engine.js';

type Provider = 'codex' | 'claude-code';
interface Target {
  taskId: string; taskName: string; kind: 'task' | 'local'; repo: string | null; provider: Provider; environment: string;
  branch: { cwd: string; branch_kind: string; branch_name: string; branch_identity: string } | null;
  existing: { chatId: string; locatorId: string; providerHomeKey: string; sessionId: string } | null;
}
interface Prepared {
  requestId: string; grant: string; ticket: string; target: Target; cwd: string; directory: string;
  providerHome: string; providerHomeKey: string; binary: string; binaryIdentity: string; fingerprint: string; expires: number;
}
interface TerminalRecord {
  requestId: string; taskId: string; provider: Provider; cwd: string; providerHomeKey: string;
  fingerprint: string; pid: number; started: string; hookSecret: string; created: number;
  nativeSessionId?: string; resume?: boolean; exitedAt?: number; closed?: boolean;
}
const prepared = new Map<string, Prepared>();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const taskIdentifier = /^[A-Za-z0-9_-]{1,64}$/;
const options = { encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024 } as const;
const wrapper = fileURLToPath(new URL('../cli.js', import.meta.url));
const fileIdentity = (p: string) => {
  const stat = fs.statSync(p);
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':');
};
const recordRoot = () => path.join(localChatsRoot(), 'desktop-terminals');
const recordPath = (id: string) => path.join(recordRoot(), id + '.json');
const recordFor = (id: string) => readJson<TerminalRecord>(recordPath(id));
const save = (record: TerminalRecord) => atomicJson(recordPath(record.requestId), record);

function scanTerminalRecords() {
  const records: TerminalRecord[] = [];
  let hasUnreadableRecord = false;
  for (const file of fs.readdirSync(privateDirectory(recordRoot()))) {
    const requestId = file.slice(0, -5);
    if (!file.endsWith('.json') || !uuid.test(requestId)) continue;
    const record = recordFor(requestId);
    if (!record || record.requestId !== requestId || typeof record.taskId !== 'string' || !taskIdentifier.test(record.taskId)
      || !Number.isSafeInteger(record.pid) || record.pid < 2 || typeof record.started !== 'string' || !record.started
      || (record.closed !== undefined && typeof record.closed !== 'boolean')) {
      hasUnreadableRecord = true;
      continue;
    }
    records.push(record);
  }
  return { records, hasUnreadableRecord };
}

function processStart(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('未知的终端进程身份');
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null;
    throw new Error('无法确认桌面终端已退出');
  }
  try {
    const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { ...options, env: { ...process.env, LC_ALL: 'C' } }).trim();
    if (start) return start;
  } catch {
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null; }
  }
  throw new Error('无法确认桌面终端进程代次');
}

function active(record: TerminalRecord): boolean {
  return !record.closed && processStart(record.pid) === record.started;
}

export async function assertNoDesktopTerminal(taskId: string): Promise<void> {
  if (!fs.existsSync(recordRoot())) return;
  const { records, hasUnreadableRecord } = scanTerminalRecords();
  if (records.some(record => record.taskId === taskId && active(record))) {
    throw new Error('此 Task 的桌面终端仍在使用工作区，请先退出终端');
  }
  if (!hasUnreadableRecord) return;

  // Before exec, the launcher consumes its grant and records workspace ownership
  // on Platform. The callers hold the same Task lock as launch consumption.
  const unresolved = '桌面终端进程回执不可读，且无法通过平台核实此 Task 的占用情况';
  const state = await platform<{ workspaceIdle?: boolean }>({ operation: 'workspace-idle', taskId })
    .catch(() => { throw new Error(unresolved); });
  if (state.workspaceIdle === false) throw new Error('此 Task 的桌面终端尚未确认退出，请先退出终端并等待同步');
  if (state.workspaceIdle !== true) throw new Error(unresolved);
}

type DesktopPlatformRequest = { operation: 'prepare' | 'consume'; requestId: string; grant: string }
  | { operation: 'closed'; requestId: string }
  | { operation: 'workspace-idle'; taskId: string };

async function platform<T = Target>(request: DesktopPlatformRequest): Promise<T> {
  const environment = process.env.WEACON_URL?.replace(/\/+$/, '');
  const auth = process.env.WEACON_AUTH;
  if (!environment?.startsWith('https://') || !auth) throw new Error('请先将本机 Weacon 绑定到 HTTPS 平台');
  const response = await fetch(environment + '/api/agents/local-chats/desktop-launch', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
    body: JSON.stringify({ ...request, agentId: getAgentId() }),
  });
  const result = await response.json() as T & { ok?: boolean; error?: string; environment?: string };
  if (!response.ok || !result.ok) throw new Error(result.error || '平台无法确认本机终端授权');
  if ((request.operation === 'prepare' || request.operation === 'consume') && result.environment !== environment) {
    throw new Error('设备与桌面客户端的平台环境不一致');
  }
  return result;
}

function providerBinary(provider: Provider): string {
  const name = provider === 'codex' ? 'codex' : 'claude';
  for (const folder of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(folder)) continue;
    try {
      const real = fs.realpathSync(path.join(folder, name));
      if (!fs.statSync(real).isFile()) continue;
      fs.accessSync(real, fs.constants.X_OK);
      return real;
    } catch { /* try the remaining login environment paths */ }
  }
  throw new Error(`本机未找到 ${name}，请检查安装及 weacon-agent 的 PATH`);
}

async function collisionCheck(target: Target, binary: string, requestId: string): Promise<void> {
  if (!target.existing) return;
  const locator = resolveLocator(target.existing, target.provider, target.existing.sessionId, target.existing.chatId);
  const { records, hasUnreadableRecord } = scanTerminalRecords();
  if (hasUnreadableRecord) throw new Error('桌面终端进程回执不可读，请核实原生会话占用');
  const known = records.filter(record => record.requestId !== requestId && record.provider === target.provider
    && record.providerHomeKey === target.existing?.providerHomeKey && active(record));
  if (known.some(record => record.nativeSessionId === locator.sessionId || (!record.nativeSessionId && record.cwd === locator.realCwd))) {
    throw new Error('会话可能仍在另一个 Weacon 终端中，请返回原终端');
  }
  await assertNativeSessionAvailable(locator, binary, new Set(known.map(record => record.pid)));
}

async function workspace(target: Target) {
  if (!taskIdentifier.test(target.taskId)) throw new Error('无效的本机 Task');
  let cwd: string;
  if (target.kind === 'task') {
    (await import('../actions/tasks.js')).assertTemporaryTaskWritable(target.taskId, 'Task 工作区已删除、正在回收或已归档');
    const home = fs.realpathSync(tasksRoot());
    const expected = path.join(home, target.taskId, 'worktree');
    const root = fs.realpathSync(taskWorktreeRoot(target.taskId));
    if (root !== expected || !isUnder(home, root)) throw new Error('Task 工作区目录已经变化');
    const repos = readTaskWorktreeRepos(target.taskId);
    if (target.repo) cwd = taskRepoDirectory(target.taskId, target.repo);
    else if (target.existing) {
      const locator = resolveLocator(target.existing, target.provider, target.existing.sessionId, target.existing.chatId);
      cwd = fs.realpathSync(locator.realCwd);
      if (cwd !== locator.realCwd || (cwd !== root && !isUnder(root, cwd))) throw new Error('原会话目录已变化，请检查 Task 工作区');
    } else if (repos.length === 1) cwd = taskRepoDirectory(target.taskId, repos[0].name);
    else if (repos.length === 0) cwd = root;
    else throw new Error('请选择此 Task 的一个仓库');
  } else {
    const branch = target.branch;
    if (!branch) throw new Error('找不到已登记的本地分支');
    cwd = fs.realpathSync(branch.cwd);
    if (cwd !== branch.cwd) throw new Error('已登记目录发生变化，请重新选择');
    const actual = await gitBranch(cwd);
    const identity = actual.branchKind === 'detached' ? actual.branchKey : actual.branchName;
    if (actual.branchKind === 'unknown' || actual.branchKind !== branch.branch_kind || identity !== branch.branch_identity) {
      throw new Error('当前分支已变化，请在原目录切回登记分支后重试');
    }
  }
  const stat = fs.statSync(cwd);
  if (!stat.isDirectory()) throw new Error('Task 工作目录不可用');
  return { cwd, directory: [stat.dev, stat.ino].join(':') };
}

export async function desktopTerminalOperation(body: Record<string, unknown>) {
  const { requestId, operation } = body;
  if (operation === 'diagnostics') {
    return { providers: await runPlugin('doctor', { provider: ['codex', 'claude-code'], requireCurrentHook: true }) };
  }
  if (operation === 'status') {
    const { desktopTerminal, connected, ownerSsoId, bindingRejected } = await (await import('../local-chats/broker.js')).localPluginStatus(false);
    return { version: 1, desktopTerminal, connected, ownerSsoId, bindingRejected, agentId: getAgentId(), environment: process.env.WEACON_URL?.replace(/\/+$/, ''), binding: fingerprint(),
      available: typeof (process as ExecutableProcess).execve === 'function' };
  }
  if (operation === 'inspect') {
    if (typeof requestId !== 'string' || !uuid.test(requestId)) throw new Error('无效的终端回执');
    const record = recordFor(requestId);
    return { running: Boolean(record && record.fingerprint === fingerprint() && active(record)) };
  }
  if (typeof requestId !== 'string' || !uuid.test(requestId)) throw new Error('无效的终端请求 ID');
  if (operation === 'prepare') {
    if (typeof (process as ExecutableProcess).execve !== 'function') throw new Error('本机 Agent 需要 Node.js 22.15 或更新版本');
    if (recordFor(requestId)) throw new Error('此启动请求已被消费，请查看现有终端');
    if (typeof body.grant !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.grant)) throw new Error('无效的终端授权');
    const target = await platform({ operation: 'prepare', requestId, grant: body.grant });
    const { cwd, directory } = await workspace(target);
    const binary = providerBinary(target.provider);
    if (target.provider === 'codex') {
      try { execFileSync(binary, ['--no-daemon', '--help'], options); }
      catch { throw new Error('此 Codex 版本不支持桌面独立进程，请更新 Codex 后重试'); }
    }
    const [diagnostic] = await runPlugin('doctor', { provider: [target.provider], requireCurrentHook: true });
    if (diagnostic?.status !== 'ready') {
      throw new Error(diagnostic?.message || '请安装或更新 Weacon Plugin，并在原生 CLI 信任 Weacon Hook');
    }
    const home = homeRegistrations().find(entry => entry.provider === target.provider
      && entry.providerHome === diagnostic.providerHome && entry.bindingFingerprint === fingerprint());
    if (!home) throw new Error('Provider Home 未登记或设备绑定已变化，请运行 plugin doctor');
    if (target.existing) resolveLocator(target.existing, target.provider, target.existing.sessionId, target.existing.chatId);
    if (target.existing && target.existing.providerHomeKey !== home.providerHomeKey) throw new Error('原生会话的 Provider Home 已变化');
    await collisionCheck(target, binary, requestId);
    for (const [id, item] of prepared) if (item.expires <= Date.now()) prepared.delete(id);
    const plan: Prepared = { requestId, grant: body.grant, ticket: randomBytes(32).toString('base64url'),
      target, cwd, directory, providerHome: home.providerHome, providerHomeKey: home.providerHomeKey,
      binary, binaryIdentity: fileIdentity(binary), fingerprint: fingerprint(), expires: Date.now() + 180_000 };
    prepared.set(requestId, plan);
    return { cwd, ticket: plan.ticket, taskId: target.taskId, taskName: target.taskName, provider: target.provider,
      binding: plan.fingerprint, node: process.execPath, wrapper };
  }
  if (operation !== 'enter') throw new Error('未知的终端操作');
  const plan = prepared.get(requestId);
  if (!plan || plan.ticket !== body.ticket || plan.expires <= Date.now() || plan.fingerprint !== fingerprint()) {
    throw new Error('本机启动授权无效或已失效，请重新选择 Task');
  }
  return withTerminalTaskLock(plan.target.taskId, async () => {
    if (recordFor(requestId) || prepared.get(requestId) !== plan) throw new Error('此启动请求已被消费');
    const pid = Number(body.pid);
    const started = processStart(pid);
    if (!started) throw new Error('终端进程已退出');
    const target = plan.target;
    const current = await workspace(target);
    if (plan.cwd !== current.cwd || plan.directory !== current.directory || fileIdentity(plan.binary) !== plan.binaryIdentity
      || !homeRegistrations().some(home => home.providerHomeKey === plan.providerHomeKey && home.bindingFingerprint === fingerprint()
        && fs.realpathSync(home.providerHome) === home.realHome)) throw new Error('本机工作目录或 CLI 安装已变化，请重新选择');
    await collisionCheck(target, plan.binary, requestId);
    const sessionId = target.existing?.sessionId ?? (target.provider === 'claude-code' ? randomUUID() : undefined);
    const record: TerminalRecord = { requestId, taskId: target.taskId, provider: target.provider, cwd: current.cwd,
      providerHomeKey: plan.providerHomeKey, fingerprint: plan.fingerprint, pid, started, created: Date.now(),
      hookSecret: randomBytes(32).toString('base64url'), nativeSessionId: sessionId, resume: Boolean(target.existing) };
    // Persist ownership before the network call. A lost consume response leaves
    // a process fence and cannot create a second CLI for this request ID.
    save(record);
    prepared.delete(requestId);
    const consumed = await platform({ operation: 'consume', requestId, grant: plan.grant });
    if (JSON.stringify(consumed.branch) !== JSON.stringify(target.branch)
      || JSON.stringify(consumed.existing) !== JSON.stringify(target.existing)) throw new Error('平台启动目标已变化，请重新选择');
    const args = target.provider === 'codex'
      ? (sessionId ? ['resume', '--no-daemon', sessionId] : ['--no-daemon'])
      : (target.existing ? ['--resume', sessionId!] : ['--session-id', sessionId!]);
    return { cwd: current.cwd, binary: plan.binary, args, provider: target.provider,
      directory: current.directory, providerHome: plan.providerHome, providerPath: process.env.PATH, ref: requestId + '.' + record.hookSecret };
  });
}

/** Accept a top-level native observation only from the corresponding launch reference. */
export function claimDesktopObservation(record: HookRecord, locator: LocalLocator): string | undefined {
  if (!record.desktopLaunchRef) return locator.desktopRequestId;
  const [requestId, secret, extra] = record.desktopLaunchRef.split('.');
  const launch = uuid.test(requestId) && !extra && recordFor(requestId);
  if (!launch || launch.closed || launch.hookSecret !== secret || launch.provider !== record.provider
    || launch.providerHomeKey !== record.providerHomeKey || launch.fingerprint !== record.bindingFingerprint
    || (launch.nativeSessionId && launch.nativeSessionId !== record.sessionId)) throw new Error('invalid or stale desktop launch identity');
  if (launch.resume) {
    if (!locator.chatId) throw new Error('invalid or stale desktop resume identity');
    return locator.desktopRequestId;
  }
  if (locator.chatId && locator.desktopRequestId !== requestId) throw new Error('invalid or stale desktop session ownership');
  if (new Date(record.observedAt).getTime() < launch.created || (locator.desktopRequestId !== requestId && fs.realpathSync(locator.cwd) !== launch.cwd)) {
    throw new Error('invalid or stale desktop launch cwd');
  }
  if (!launch.nativeSessionId) {
    launch.nativeSessionId = record.sessionId;
    save(launch);
  }
  return requestId;
}

const CLOSE_RETRY_DELAY_MS = 30_000;
const closeRetryAt = new Map<string, number>();
let closeRetryBinding: string | undefined;
let settling = false;
export async function settleDesktopTerminals(): Promise<void> {
  if (settling || !fs.existsSync(recordRoot())) return;
  settling = true;
  try {
    const binding = fingerprint();
    if (closeRetryBinding !== binding) {
      closeRetryBinding = binding;
      closeRetryAt.clear();
    }
    const queue = privateDirectory(path.join(localChatsRoot(), 'queue'));
    const observations = fs.readdirSync(queue).flatMap(file => {
      const item = readJson<HookRecord | { record: HookRecord }>(path.join(queue, file));
      return item ? [('record' in item ? item.record : item)] : [];
    });
    let uploads = 0;
    const retryAt = (record: TerminalRecord) => closeRetryAt.get(record.requestId) ?? 0;
    // Prioritize unattempted receipts even if a slow batch outlasts the retry delay.
    const pending = scanTerminalRecords().records.sort((a, b) => retryAt(a) - retryAt(b) || a.requestId.localeCompare(b.requestId));
    for (const record of pending) {
      if (record.closed || retryAt(record) > Date.now()) continue;
      try {
        if (active(record)) continue;
        if (!record.exitedAt) {
          save({ ...record, exitedAt: Date.now() });
          continue;
        }
        // Wait for late Hook events before closing an empty launch.
        const queued = observations.some(observation => observation.desktopLaunchRef?.startsWith(record.requestId + '.')
          || (record.nativeSessionId && observation.sessionId === record.nativeSessionId));
        if ((queued && record.fingerprint === binding) || Date.now() - record.exitedAt < 3000) continue;
        if (uploads >= 20 || fingerprint() !== binding) break;
        uploads++;
        await platform({ operation: 'closed', requestId: record.requestId });
        save({ ...record, closed: true });
        closeRetryAt.delete(record.requestId);
      } catch {
        closeRetryAt.set(record.requestId, Date.now() + CLOSE_RETRY_DELAY_MS);
      }
    }
  } catch { /* Retry at the next existing local-chat poll. */ }
  finally { settling = false; }
}

type ExecutableProcess = NodeJS.Process & {
  execve?: (file: string, args: string[], env: Record<string, string>) => never;
};

function macLoginEnvironment(): NodeJS.ProcessEnv {
  if (process.platform !== 'darwin') return {};
  const shell = os.userInfo().shell;
  if (!shell || !path.isAbsolute(shell) || !['bash', 'zsh', 'sh', 'fish', 'ksh'].includes(path.basename(shell))) return {};
  const quote = (literal: string) => "'" + literal.replaceAll("'", "'\\''") + "'";
  const marker = 'WEACON_DESKTOP_LOGIN_ENV=' + randomBytes(16).toString('hex') + ':';
  const program = 'process.stdout.write(' + JSON.stringify(marker) + '+JSON.stringify(process.env)+"\\n")';
  const shellEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('WEACON_')));
  const child = spawnSync(shell, ['-l', '-c', 'exec ' + quote(process.execPath) + ' -e ' + quote(program)], {
    ...options, cwd: os.homedir(), stdio: ['ignore', 'pipe', 'ignore'], env: shellEnvironment,
  });
  const snapshot = child.stdout?.split('\n').find(line => line.startsWith(marker));
  if (child.status !== 0 || !snapshot) return {};
  try {
    const value = JSON.parse(snapshot.slice(marker.length)) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}

export async function enterDesktopTerminal(requestId: string, ticket: string, control: { url: string; token: string }) {
  const execve = (process as ExecutableProcess).execve;
  if (!execve || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error('桌面终端需要 PTY 和 Node.js 22.15 或更新版本');
  const response = await fetch(control.url + '/internal/local-chats/desktop-terminal', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { authorization: 'Bearer ' + control.token, 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'enter', requestId, ticket, pid: process.pid }),
  });
  const plan = await response.json() as { ok: boolean; error?: string; cwd: string; binary: string;
    args: string[]; provider: Provider; directory: string; providerHome: string; providerPath?: string; ref: string };
  if (!response.ok || !plan.ok) throw new Error(plan.error || '无法获取本机终端启动凭据');
  const stat = fs.statSync(plan.cwd);
  if (!stat.isDirectory() || fs.realpathSync(plan.cwd) !== plan.cwd || [stat.dev, stat.ino].join(':') !== plan.directory) {
    throw new Error('Task 实际工作目录已变化，请重新选择');
  }
  process.chdir(plan.cwd);
  const env = Object.fromEntries(Object.entries({ ...process.env, ...macLoginEnvironment() }).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
      && !/^(WEACON_|CODEX_THREAD_ID$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$|GIT_DIR$|GIT_WORK_TREE$)/.test(entry[0]),
  ));
  env.HOME = os.homedir();
  env.PATH = [path.dirname(process.execPath), ...[env.PATH, plan.providerPath].filter(Boolean).join(path.delimiter).split(path.delimiter)
    .filter(directory => path.isAbsolute(directory))].join(path.delimiter);
  env.PWD = plan.cwd;
  env.TERM = 'xterm-256color';
  env.WEACON_DESKTOP_LAUNCH = plan.ref;
  env[plan.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = plan.providerHome;
  execve(plan.binary, [plan.binary, ...plan.args], env);
}
