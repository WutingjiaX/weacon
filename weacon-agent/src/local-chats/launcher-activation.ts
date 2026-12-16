import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { discoverLocalControl } from '../local-control.js';
import { withFileLock } from '../plugin-core/plugin-config.js';
import { atomicJson, localChatsRoot, privateDirectory, readJson } from './store.js';

type AgentRef = Record<string, unknown>;
type Operation = 'list' | 'start' | 'status';
type Broker = (operation: Operation, ref?: AgentRef) => Promise<Record<string, unknown>>;
interface SessionIdentity {
  provider: 'traex' | 'antigravity';
  bindingFingerprint: string;
  providerHomeKey: string;
  sessionId: string;
  cwd: string;
  transcriptPath: string;
}
interface LaunchScope extends Pick<SessionIdentity, 'provider' | 'bindingFingerprint' | 'providerHomeKey' | 'cwd'> {
  agentRef?: AgentRef;
  prompt?: string;
  resume?: string;
}
interface PendingLaunch { sessionId: string; agentRef: AgentRef; startedAt: number }
interface LaunchReceipt { activationId: string; entrypoint: string; chatUrl?: string }

class UnconfirmedActivation extends Error {}
class ActivationRejected extends Error {}
const UNSUPPORTED_ACTIVATION = new Set(['LOCAL_AGENT_PLATFORM_UPGRADE', 'LOCAL_AGENT_ACTIVATION_SCHEMA_REQUIRED']);

function errorText(value: unknown, fallback: string): string {
  return typeof value === 'string' && value ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500) : fallback;
}

export function nativeLaunchBroker(identity: SessionIdentity, signal?: AbortSignal): Broker {
  return async (operation, agentRef) => {
    signal?.throwIfAborted();
    const discovered = discoverLocalControl();
    if ('error' in discovered) throw new UnconfirmedActivation(`本机 Weacon Agent 暂不可达（${discovered.error}）`);
    const { state: control } = discovered;
    if (control.bindingFingerprint !== identity.bindingFingerprint) throw new ActivationRejected('本机 Weacon 绑定已变更');
    const evidence = Buffer.from(JSON.stringify({ ...identity, issuedAt: Date.now() })).toString('base64url');
    const signature = createHmac('sha256', control.token).update(evidence).digest('base64url');
    const timeout = AbortSignal.timeout(60_000);
    let response: Response;
    let result: Record<string, unknown> | null;
    try {
      response = await fetch(`${control.url}/internal/local-chats/agent`, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ operation, sessionProof: `${evidence}.${signature}`, ...(agentRef ? { agentRef } : {}) }),
      });
      result = await response.json() as Record<string, unknown> | null;
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new UnconfirmedActivation('本机 Weacon Agent 没有返回可验证的回执');
    }
    if (operation === 'status' && result?.state === 'unconfirmed') return result;
    if (response.ok && result?.ok === true) return result;
    const message = errorText(result?.error ?? result?.code, 'Weacon Agent 未确认启动');
    if (result?.state !== 'failed' && (result?.state === 'unconfirmed' || result?.code === 'LOCAL_AGENT_PLATFORM_UNAVAILABLE'
      || (response.status >= 500 && !UNSUPPORTED_ACTIVATION.has(String(result?.code ?? ''))) || response.status === 408
      || (response.status === 401 && typeof result?.code !== 'string'))) {
      throw new UnconfirmedActivation(message);
    }
    throw new ActivationRejected(message);
  };
}

async function activate(broker: Broker, ref: AgentRef, retry?: (message: string) => Promise<boolean>): Promise<LaunchReceipt> {
  const start = async () => {
    const { state, activationId, entrypoint, chatUrl } = await broker('start', ref);
    if ((state !== 'pending_native' && state !== 'attached') || typeof activationId !== 'string' || !activationId
      || typeof entrypoint !== 'string' || !path.isAbsolute(entrypoint)) throw new UnconfirmedActivation('平台没有返回完整的 Weacon Agent 启动回执');
    if (!fs.statSync(entrypoint, { throwIfNoEntry: false })?.isFile()) throw new UnconfirmedActivation('本机 Weacon Agent 配置入口暂不可用');
    return { activationId, entrypoint, ...(typeof chatUrl === 'string' ? { chatUrl } : {}) };
  };
  try { return await start(); }
  catch (error) { if (!(error instanceof UnconfirmedActivation)) throw error; }
  for (;;) {
    try { await broker('status'); }
    catch (error) { if (!(error instanceof UnconfirmedActivation)) throw error; }
    try { return await start(); }
    catch (error) {
      if (!(error instanceof UnconfirmedActivation) || !retry || !await retry(error.message)) throw error;
    }
  }
}

const PENDING_MAX_AGE = 24 * 60 * 60_000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

interface LaunchRecovery {
  resume?: string;
  previousAgent?: AgentRef;
  activate(sessionId: string, broker: Broker, ref: AgentRef, retry?: (message: string) => Promise<boolean>): Promise<LaunchReceipt>;
}

/** Reserve the exact launch intent until a receipt is confirmed or definitively rejected. */
export async function withNativeLaunchRecovery<T>(scope: LaunchScope, prepare: (recovery: LaunchRecovery) => Promise<T>): Promise<T> {
  const directory = privateDirectory(path.join(localChatsRoot(), 'launcher-recovery'));
  const key = createHash('sha256').update(JSON.stringify([
    scope.provider, scope.bindingFingerprint, scope.providerHomeKey, scope.cwd, scope.agentRef, scope.prompt,
  ])).digest('hex');
  const file = path.join(directory, `${key}.json`);

  return withFileLock(file, async () => {
    const prior = readJson<PendingLaunch>(file);
    if (!prior && fs.existsSync(file)) throw new Error('本机 Weacon 启动恢复记录无法读取');
    if (prior && (!UUID.test(prior.sessionId) || !prior.agentRef || !Number.isSafeInteger(prior.startedAt))) {
      throw new Error('本机 Weacon 启动恢复记录无效');
    }
    const pending = prior && Date.now() - prior.startedAt < PENDING_MAX_AGE ? prior : null;
    if (prior && !pending) fs.rmSync(file, { force: true });
    if (pending && scope.resume !== pending.sessionId) {
      throw new Error(`原生会话 ${pending.sessionId} 的启动回执仍待确认。原生会话可恢复时，请加 --resume ${pending.sessionId} 重试。`);
    }
    let attempted = false;
    try {
      return await prepare({ resume: scope.resume, previousAgent: pending?.agentRef,
        activate: async (sessionId, broker, ref, retry) => {
          if (!UUID.test(sessionId) || (pending && sessionId !== pending.sessionId)) throw new Error('Weacon 启动恢复需要原生会话身份一致');
          atomicJson(file, { sessionId, agentRef: ref, startedAt: pending?.startedAt ?? Date.now() });
          attempted = true;
          try {
            const receipt = await activate(broker, ref, retry);
            fs.rmSync(file, { force: true });
            return receipt;
          } catch (error) {
            if (error instanceof ActivationRejected) { fs.rmSync(file, { force: true }); throw error; }
            const detail = error instanceof Error ? errorText(error.message, '') : '';
            throw new Error(`原生会话 ${sessionId} 的启动回执仍待确认，任务尚未发送。原生会话可恢复时，请加 --resume ${sessionId} 重试。${detail ? ` ${detail}` : ''}`);
          }
        },
      });
    } catch (error) {
      if (!pending || attempted) throw error;
      const detail = error instanceof Error ? errorText(error.message, '') : '';
      throw new Error(`暂时无法恢复原生会话 ${pending.sessionId}，原启动记录已保留。${detail ? ` ${detail}` : ''}`);
    }
  });
}
