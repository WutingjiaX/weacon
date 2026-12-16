import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { AgentConfigError, type AgentConfig, type AgentScope } from '../agent-config-client.js';
import { bundleEntries } from '../agent-config-files.js';
import { getAgentId } from '../identity.js';
import { activationAssets, activationFilesMatch, cacheActivationAssets, materializeActivationAssets, readActivationAsset } from './activation-assets.js';
import { hasNativeUserQuery } from './admission.js';
import { gitBranch, reportableBranch } from './git-branch.js';
import { nativeFirstQuery, nativeRuntimeState, registerLocator } from './locator.js';
import { verifyLocalSessionProof, type VerifiedLocalSession } from './session-proof.js';
import { atomicJson, fingerprint, homeRegistrations, localChatsRoot, readJson, readLocator, saveLocator } from './store.js';

interface AgentRef { scope: AgentScope; agentId: number; teamId?: number }
interface Snapshot extends AgentConfig { globalId: number; revision: number }
interface ActivationReceipt {
  activationId: string; requestId: string; state: 'pending_native' | 'attached' | 'failed';
  chatId?: string; taskId?: string; folderId?: string; chatUrl?: string; code?: string; error?: string;
}
interface AgentRun {
  requestId: string; session: VerifiedLocalSession; agentRef: AgentRef; configId: number; revision: number;
  name: string; version: string; digest: string; directory?: string; createdAt: number;
  receipt?: ActivationReceipt; preparedChatId?: string; attachEvent?: Record<string, unknown>;
  preparationFailure?: { code: string; error: string };
  retryAt?: number; attempts?: number;
}
interface LegacyAgentRun {
  agentRef: AgentRef; configId: number; revision: number; createdAt: number;
  registration?: { chatId: string; taskId: string; chatUrl: string };
  failure?: { code: string; error: string };
  retryAt?: number;
}

type FailureCode = 'LOCAL_AGENT_HISTORY_UNAVAILABLE' | 'LOCAL_AGENT_PROVIDER_REVOKED' | 'LOCAL_AGENT_ATTACH_REJECTED';
const HISTORY_WAIT_MS = 24 * 60 * 60_000;
const ACTIVATE_ERRORS: Record<string, string> = {
  LOCAL_AGENT_HISTORY_UNAVAILABLE: '平台还没有可验证的原生会话历史，请检查当前 CLI 的持久化设置',
  LOCAL_AGENT_PROVIDER_REVOKED: '当前 Provider 的本地接入已停用',
  LOCAL_AGENT_ATTACH_REJECTED: '平台拒绝关联当前原生会话',
  LOCAL_AGENT_ACCESS_REVOKED: '该 Weacon Agent 的访问权限已变更',
  LOCAL_AGENT_CHAT_HIDDEN: '该原生会话在平台已隐藏',
  LOCAL_CHAT_NOT_REGISTERED: '该原生会话尚未登记或已隐藏',
};
const mutexes = new Map<string, Promise<unknown>>();
let pendingRuns: { directory: string; locatorIds: Set<string> } | undefined;
let legacyRuns: { directory: string; locatorIds: Set<string> } | undefined;
let worker: Promise<void> | undefined;

function runDirectory(binding: string) { return path.join(localChatsRoot(), 'agent-activations', binding); }
function runFile(locatorId: string, binding: string) { return path.join(runDirectory(binding), `${locatorId}.json`); }
function writeRun(file: string, run: AgentRun) {
  atomicJson(file, run);
  if (pendingRuns?.directory !== path.dirname(file)) return;
  if (run.preparationFailure || run.receipt?.state === 'failed'
    || (run.receipt?.state === 'attached' && attachedLocatorMatches(run.session, run.receipt))) pendingRuns.locatorIds.delete(run.session.locatorId);
  else pendingRuns.locatorIds.add(run.session.locatorId);
}

async function lockRun<T>(file: string, work: () => Promise<T>): Promise<T> {
  const previous = mutexes.get(file);
  const current = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(work);
  mutexes.set(file, current);
  try { return await current; }
  finally { if (mutexes.get(file) === current) mutexes.delete(file); }
}

async function platformAgentRequest(endpoint: 'agent-configs' | 'activations' | 'agent-binding', body: Record<string, unknown>, timeout: number) {
  const weaconUrl = process.env.WEACON_URL;
  const auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) throw new AgentConfigError('请先启动并绑定 weacon-agent', 'CONTEXT_REQUIRED', 503);
  let response: Response;
  try {
    response = await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/local-chats/${endpoint}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, agentId: getAgentId() }),
    });
  } catch {
    throw new AgentConfigError('Weacon 平台暂不可达，请用同一请求重试或查询', 'LOCAL_AGENT_PLATFORM_UNAVAILABLE', 503);
  }
  const result = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (response.status === 404 && !result?.code) throw new AgentConfigError('本地 Agent 启动回执需要升级 Weacon Platform', 'LOCAL_AGENT_PLATFORM_UPGRADE', 503);
  if (!response.ok || result?.ok !== true) {
    throw new AgentConfigError(String(result?.error ?? `HTTP ${response.status}`), String(result?.code ?? 'PLATFORM_ERROR'), response.status);
  }
  return result;
}

function resolveAgentRef(value: unknown): AgentRef {
  const target = value as Partial<AgentRef> | null;
  if (!target || !Number.isSafeInteger(target.agentId) || target.agentId! < 1
    || (target.scope !== 'personal' && target.scope !== 'team')
    || (target.scope === 'personal' && target.teamId !== undefined)
    || (target.scope === 'team' && (!Number.isSafeInteger(target.teamId) || target.teamId! < 1))) {
    throw new AgentConfigError('请选择有效的个人或团队 Agent', 'INVALID_AGENT_REF', 400);
  }
  return { scope: target.scope, agentId: target.agentId!, ...(target.teamId === undefined ? {} : { teamId: target.teamId }) };
}

function sameAgent(left: AgentRef, right: AgentRef): boolean {
  return left.scope === right.scope && left.agentId === right.agentId && left.teamId === right.teamId;
}

function receiptResponse(run: AgentRun, withFiles = false): Record<string, unknown> {
  const receipt = run.receipt;
  if (!receipt && run.preparationFailure) return { ok: false, state: 'failed', ...run.preparationFailure, requestId: run.requestId };
  if (!receipt) return { ok: false, state: 'unconfirmed', code: 'LOCAL_AGENT_RECEIPT_REQUIRED', requestId: run.requestId };
  if (receipt.state === 'failed') return { ...receipt, ok: false,
    error: receipt.error ?? ACTIVATE_ERRORS[receipt.code ?? ''] ?? '平台当前无法使用这条 Agent 启动记录' };
  return { ...receipt, ok: true, agent: { ...run.agentRef, name: run.name, revision: run.revision },
    ...(withFiles && run.directory ? { directory: run.directory, entrypoint: path.join(run.directory, 'AGENTS.md') } : {}) };
}

function locatorFor(session: VerifiedLocalSession) {
  try { return readLocator(session.locatorId); }
  catch { return undefined; }
}

function attachedLocatorMatches(session: VerifiedLocalSession, receipt: ActivationReceipt) {
  const locator = locatorFor(session);
  return Boolean(receipt.chatId && receipt.taskId && locator && locator.chatId === receipt.chatId && locator.taskId === receipt.taskId
    && (!receipt.folderId || locator.folderId === receipt.folderId));
}

function saveAttachedLocator(session: VerifiedLocalSession, receipt: ActivationReceipt): void {
  if (!receipt.chatId || !receipt.taskId) throw new Error('invalid local Agent Chat attachment');
  if (attachedLocatorMatches(session, receipt)) return;
  const locator = locatorFor(session) ?? (session.cwd ? registerLocator({ ...session, cwd: session.cwd,
    event: 'NativeUpdate', eventId: randomUUID(), observedAt: new Date().toISOString() }) : undefined);
  if (!locator) throw new Error('attached local Agent session locator is unavailable');
  if ((locator.chatId && locator.chatId !== receipt.chatId) || (locator.taskId && locator.taskId !== receipt.taskId)) {
    throw new Error('local Agent activation changed the native Chat');
  }
  Object.assign(locator, { chatId: receipt.chatId, taskId: receipt.taskId, ...(receipt.folderId ? { folderId: receipt.folderId } : {}) });
  saveLocator(locator);
}

async function platformActivation(run: AgentRun, operation: string, fields: Record<string, unknown> = {}) {
  const result = await platformAgentRequest('activations', { operation, requestId: run.receipt?.requestId ?? run.requestId, ...fields }, 8_000);
  const { activationId, state, requestId, chatId, taskId, folderId, chatUrl, code, error } = result as unknown as ActivationReceipt;
  if (!activationId || !requestId || !['pending_native', 'attached', 'failed'].includes(state)
    || (run.receipt && activationId !== run.receipt.activationId)) throw new Error('invalid local Agent activation receipt');
  if (state !== 'attached') return { activationId, requestId, state, code, error };
  if (!chatId || !taskId || typeof chatUrl !== 'string' || !chatUrl.startsWith('/') || chatUrl.startsWith('//')) {
    throw new Error('invalid local Agent Chat attachment');
  }
  const platformUrl = new URL(process.env.WEACON_URL!);
  const link = new URL(chatUrl, platformUrl);
  if (link.origin !== platformUrl.origin) throw new Error('invalid local Agent Chat link');
  return { activationId, requestId, state, chatId, taskId, folderId, chatUrl: link.href };
}

async function updateReceipt(file: string, run: AgentRun, operation: string, fields?: Record<string, unknown>) {
  const receipt = await platformActivation(run, operation, fields);
  const updated = { ...run, receipt, preparationFailure: undefined, retryAt: undefined, attempts: undefined };
  // Keep the activation recoverable until the local history reader can resolve it.
  if (receipt.state === 'attached') saveAttachedLocator(run.session, receipt);
  writeRun(file, updated);
  return updated;
}

async function prepareActivation(file: string, run: AgentRun) {
  const { provider, providerHomeKey, sessionId, locatorId } = run.session;
  try {
    return await updateReceipt(file, run, 'prepare', { agentRef: run.agentRef, configId: run.configId, revision: run.revision,
      provider, providerHomeKey, nativeSessionId: sessionId, locatorId, ...(run.preparedChatId ? { chatId: run.preparedChatId } : {}) });
  } catch (error) {
    if (error instanceof AgentConfigError && error.status && [400, 403, 404, 409, 410, 413, 422].includes(error.status)) {
      writeRun(file, { ...run, preparationFailure: { code: error.code, error: error.message } });
    }
    throw error;
  }
}

async function makeAttachEvent(run: AgentRun) {
  const { session } = run;
  const cwd = session.cwd ?? locatorFor(session)?.cwd;
  if (!cwd) return;
  const eventId = randomUUID();
  const observedAt = new Date().toISOString();
  let locator;
  try { locator = registerLocator({ ...session, cwd, eventId, observedAt, event: 'UserPromptSubmit' }); }
  catch (error) {
    if ((error as Error).message === 'native session not written yet' || /identity not confirmed/.test(String(error))) return;
    throw error;
  }
  if (locator.locatorId !== session.locatorId || !await hasNativeUserQuery(locator)) return;
  const branch = locator.initialBranch ?? await gitBranch(locator.cwd);
  const firstQuery = nativeFirstQuery(locator);
  const latest = readLocator(locator.locatorId);
  latest.sequence += 1;
  latest.initialBranch ??= branch;
  saveLocator(latest);
  return { protocolVersion: 1, eventId, observedAt, agentId: getAgentId(), provider: locator.provider, sessionId: locator.sessionId,
    providerHomeKey: locator.providerHomeKey, locatorId: locator.locatorId, cwd: locator.cwd,
    branchKind: branch.branchKind, branchName: reportableBranch(branch.branchName), ...(branch.branchKey ? { branchKey: branch.branchKey } : {}),
    ...(firstQuery ? { firstQuery } : {}), eventType: 'prompt', sequence: latest.sequence, runtimeState: nativeRuntimeState(locator, 'UserPromptSubmit') };
}

async function reportFailure(file: string, run: AgentRun, code: FailureCode) {
  return updateReceipt(file, run, 'fail', { code });
}

async function attachActivation(file: string, run: AgentRun) {
  if (run.receipt?.state !== 'pending_native' || (run.retryAt ?? 0) > Date.now()) return;
  const { session } = run;
  if (!homeRegistrations().some((home) => home.bindingFingerprint === session.bindingFingerprint && home.providerHomeKey === session.providerHomeKey)) {
    await reportFailure(file, run, 'LOCAL_AGENT_PROVIDER_REVOKED');
    return;
  }
  const locator = locatorFor(session);
  if (!run.attachEvent && locator?.chatId) {
    await updateReceipt(file, run, 'attach', { chatId: locator.chatId, locatorId: locator.locatorId });
    return;
  }
  if (!run.attachEvent) {
    let event;
    try { event = await makeAttachEvent(run); }
    catch {
      await reportFailure(file, run, 'LOCAL_AGENT_HISTORY_UNAVAILABLE');
      return;
    }
    if (!event) {
      if (Date.now() - run.createdAt >= HISTORY_WAIT_MS) await reportFailure(file, run, 'LOCAL_AGENT_HISTORY_UNAVAILABLE');
      return;
    }
    run = { ...run, attachEvent: event };
    writeRun(file, run);
  }
  try { await updateReceipt(file, run, 'attach', { event: run.attachEvent }); }
  catch (error) {
    if (error instanceof AgentConfigError && error.status && [400, 403, 409, 410, 422].includes(error.status)) {
      await reportFailure(file, run, 'LOCAL_AGENT_ATTACH_REJECTED');
      return;
    }
    throw error;
  }
}

function loadRunIds(directory: string): Set<string> {
  try { return new Set(readdirSync(directory).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).map((name) => name.slice(0, -5))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
}

function legacyDirectory(binding: string) { return path.join(localChatsRoot(), 'agent-runs', binding); }

/** Previous Agents may already have handed back assets before native registration. Finish those receipts as before. */
async function drainLegacyRuns(binding: string) {
  const directory = legacyDirectory(binding);
  if (legacyRuns?.directory !== directory) legacyRuns = { directory, locatorIds: loadRunIds(directory) };
  for (const locatorId of legacyRuns.locatorIds) {
    const legacyFile = path.join(directory, `${locatorId}.json`);
    const file = runFile(locatorId, binding);
    if (mutexes.has(file)) continue;
    await lockRun(file, async () => {
      const legacy = readJson<LegacyAgentRun>(legacyFile);
      if (!legacy || legacy.registration || legacy.failure || readJson<AgentRun>(file)) { legacyRuns?.locatorIds.delete(locatorId); return; }
      if ((legacy.retryAt ?? 0) > Date.now()) return;
      let locator;
      try { locator = readLocator(locatorId); } catch { /* native history has not appeared */ }
      if (!locator?.chatId) {
        if (Date.now() - legacy.createdAt > HISTORY_WAIT_MS) atomicJson(legacyFile, { ...legacy,
          failure: { code: 'LOCAL_AGENT_HISTORY_UNAVAILABLE', error: '原生会话登记超期' } });
        return;
      }
      if (!homeRegistrations().some((home) => home.providerHomeKey === locator.providerHomeKey && home.bindingFingerprint === binding)) return;
      try {
        const result = await platformAgentRequest('agent-binding', { locatorId, chatId: locator.chatId,
          agentRef: legacy.agentRef, configId: legacy.configId, revision: legacy.revision }, 8_000);
        if (result.chatId !== locator.chatId || result.taskId !== locator.taskId || typeof result.chatUrl !== 'string'
          || !result.chatUrl.startsWith('/') || result.chatUrl.startsWith('//')) throw new Error('invalid old Agent binding receipt');
        const platform = new URL(process.env.WEACON_URL!);
        const url = new URL(result.chatUrl, platform);
        if (url.origin !== platform.origin) throw new Error('invalid old Agent binding link');
        atomicJson(legacyFile, { ...legacy, registration: { chatId: result.chatId, taskId: result.taskId, chatUrl: url.href } });
      } catch (error) {
        const terminal = error instanceof AgentConfigError && error.status && [400, 401, 403, 404, 409, 410, 422].includes(error.status);
        atomicJson(legacyFile, terminal ? { ...legacy, failure: { code: error.code, error: error.message } }
          : { ...legacy, retryAt: Date.now() + 60_000 });
      }
    });
  }
}

export function drainLocalAgentRuns(): Promise<void> {
  if (worker) return worker;
  worker = (async () => {
    const binding = fingerprint();
    const directory = runDirectory(binding);
    if (pendingRuns?.directory !== directory) pendingRuns = { directory, locatorIds: loadRunIds(directory) };
    const { locatorIds } = pendingRuns;
    for (const locatorId of locatorIds) {
      const file = runFile(locatorId, binding);
      if (mutexes.has(file)) continue;
      await lockRun(file, async () => {
        let run = readJson<AgentRun>(file);
        if (!run || run.preparationFailure || run.receipt?.state === 'failed') { locatorIds.delete(locatorId); return; }
        if (run.receipt?.state === 'attached' && attachedLocatorMatches(run.session, run.receipt)) { locatorIds.delete(locatorId); return; }
        if ((run.retryAt ?? 0) > Date.now()) return;
        try {
          if (run.receipt?.state === 'attached') {
            // Earlier versions could persist the receipt and crash before the locator write.
            saveAttachedLocator(run.session, run.receipt);
            writeRun(file, { ...run, retryAt: undefined, attempts: undefined });
            return;
          }
          // A lost prepare reply may have committed. Recovery checks that receipt
          // without initiating a new platform reservation on the user's behalf.
          if (!run.receipt) run = await updateReceipt(file, run, 'status');
          await attachActivation(file, run);
        } catch (error) {
          const latest = readJson<AgentRun>(file) ?? run;
          if ((!latest.receipt && Date.now() - latest.createdAt > HISTORY_WAIT_MS)
            || (!latest.receipt && error instanceof AgentConfigError && error.status === 404)) {
            locatorIds.delete(locatorId);
            return;
          }
          if (latest.receipt?.state === 'failed') return;
          const attempts = (latest.attempts ?? 0) + 1;
          writeRun(file, { ...latest, attempts, retryAt: Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6)) });
        }
      });
    }
    await drainLegacyRuns(binding);
  })().catch((error) => { console.warn('[local-chats] Agent registration worker failed:', error instanceof Error ? error.name : 'unknown'); })
    .finally(() => { worker = undefined; });
  return worker;
}

async function loadConfig(agentRef: AgentRef): Promise<Snapshot> {
  const { agent } = await platformAgentRequest('agent-configs', { operation: 'get', agentRef }, 40_000) as { agent?: Snapshot };
  if (!agent || !sameAgent(agentRef, { scope: agent.scope, agentId: agent.id, teamId: agent.teamId })
    || !Number.isSafeInteger(agent.globalId) || agent.globalId < 1 || !Number.isSafeInteger(agent.revision) || agent.revision < 1) {
    throw new AgentConfigError('平台返回的 Agent 配置与选择不一致', 'INVALID_AGENT_SNAPSHOT', 502);
  }
  return agent;
}

async function checkConfig(run: AgentRun): Promise<void> {
  const { agent } = await platformAgentRequest('agent-configs', { operation: 'check', agentRef: run.agentRef }, 15_000);
  if ((agent as { globalId?: number } | null)?.globalId !== run.configId) {
    throw new AgentConfigError('当前会话的 Agent 已变化，请在新的原生会话中重新开始', 'LOCAL_AGENT_CONFIG_CHANGED', 409);
  }
}

async function assetsFor(run: AgentRun) {
  try { return await activationAssets(run.requestId, run.digest); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const config = await loadConfig(run.agentRef);
    if (config.globalId !== run.configId || config.revision !== run.revision || config.version !== run.version) {
      throw new AgentConfigError('原配置快照已清理，当前配置版本已变化，请确认后在新的原生会话中执行', 'LOCAL_AGENT_SNAPSHOT_EXPIRED', 409);
    }
    if (await cacheActivationAssets(run.requestId, config) !== run.digest) throw new Error('Agent snapshot contents changed');
    return bundleEntries(config);
  }
}

export async function localAgentRunOperation(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { operation, sessionProof } = body;
  if (typeof sessionProof !== 'string') throw new AgentConfigError('缺少当前终端会话的 Weacon 插件凭证', 'LOCAL_SESSION_REQUIRED', 400);
  const session = verifyLocalSessionProof(sessionProof);
  if (operation === 'list') return platformAgentRequest('agent-configs', { operation }, 15_000);
  if (operation !== 'status' && operation !== 'start' && operation !== 'read') throw new AgentConfigError('未知的本地 Agent 操作', 'INVALID_REQUEST', 400);
  const file = runFile(session.locatorId, session.bindingFingerprint);
  return lockRun(file, async () => {
    let run = readJson<AgentRun>(file);
    const legacy = !run ? readJson<LegacyAgentRun>(path.join(legacyDirectory(session.bindingFingerprint), `${session.locatorId}.json`)) : null;
    if (operation === 'status') {
      if (!run) {
        if (legacy?.failure) return { ok: false, state: 'failed', ...legacy.failure };
        if (legacy) return { ok: true, state: legacy.registration ? 'registered' : 'pending', ...legacy.registration };
        return { ok: true, state: 'none' };
      }
      if (run.preparationFailure && !run.receipt) return receiptResponse(run);
      if (!run.receipt) {
        try { run = await updateReceipt(file, run, 'status'); }
        catch (error) {
          if (error instanceof AgentConfigError && error.status === 404) return receiptResponse(run);
          throw error;
        }
      } else run = await updateReceipt(file, run, 'status');
      return receiptResponse(run);
    }
    if (operation === 'read') {
      if (!run?.receipt || run.receipt.state === 'failed') throw new AgentConfigError('请先完成 Agent 启动登记', 'LOCAL_AGENT_RECEIPT_REQUIRED', 409);
      await checkConfig(run);
      run = await updateReceipt(file, run, 'status');
      if (run.receipt?.state === 'failed') return receiptResponse(run);
      return readActivationAsset(await assetsFor(run), body.resource);
    }
    const agentRef = resolveAgentRef(body.agentRef);
    const prior = run ?? (legacy?.failure ? undefined : legacy);
    if (prior && !sameAgent(prior.agentRef, agentRef)) {
      throw new AgentConfigError('当前终端会话已选择其他 Agent，请打开一个新的原生会话', 'LOCAL_AGENT_ALREADY_SELECTED', 409);
    }
    if (!run) {
      const config = await loadConfig(agentRef);
      const requestId = randomUUID();
      const digest = await cacheActivationAssets(requestId, config);
      const directory = await materializeActivationAssets(bundleEntries(config), config);
      verifyLocalSessionProof(sessionProof);
      run = { requestId, session, agentRef, configId: config.globalId, revision: config.revision, name: config.name,
        version: config.version, digest, directory, preparedChatId: locatorFor(session)?.chatId, createdAt: Date.now() };
      writeRun(file, run);
    } else {
      await checkConfig(run);
      if (run.receipt) run = await updateReceipt(file, run, 'status');
      if (run.receipt?.state === 'failed') return receiptResponse(run);
      const entries = await assetsFor(run);
      if (!run.directory || !await activationFilesMatch(run.directory, entries)) {
        run.directory = await materializeActivationAssets(entries, { id: agentRef.agentId, scope: agentRef.scope, teamId: agentRef.teamId,
          name: run.name, version: run.version });
        writeRun(file, run);
      }
    }
    if (!run.receipt) run = await prepareActivation(file, run);
    if (run.receipt?.state === 'pending_native') void drainLocalAgentRuns();
    return receiptResponse(run, true);
  });
}
