import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { weaconHome } from '../identity.js';
import { fingerprint } from '../local-chats/store.js';
import { sendCallback } from '../callback.js';
import type { PluginResult } from '../plugin-core/plugin-engine.js';
import type { ActionResult } from './index.js';

const providers = ['claude-code', 'codex', 'traex', 'pi'];
const instance = crypto.randomUUID();
interface Receipt {
  actionId: string;
  actionType?: 'plugin-install' | 'plugin-uninstall';
  binding: string;
  instance: string;
  status: 'running' | 'done' | 'failed' | 'unknown';
  providers: string[];
  results?: PluginResult[];
  error?: string;
  checkedAt: string;
  terminalReported?: boolean;
  persistenceError?: string;
}
let active: Receipt | undefined;
let reconcileRequest: Promise<ActionResult> | undefined;
export function pluginMutationActive(): boolean { return Boolean(active || reconcileRequest); }
let statusRequest: Promise<PluginResult[]> | undefined;
let latestReceipt: Receipt | undefined;
const unsettled = new Map<string, { receipt: Receipt; updateLatest: boolean }>();
let flushRequest: Promise<void> | undefined;
function receiptKey(receipt: Receipt): string { return `${receipt.binding}:${receipt.actionId}`; }
function retainTerminal(receipt: Receipt, updateLatest: boolean): Receipt {
  if (updateLatest) latestReceipt = receipt;
  const key = receiptKey(receipt);
  unsettled.set(key, { receipt, updateLatest: updateLatest || unsettled.get(key)?.updateLatest === true });
  return receipt;
}
function persistTerminal(receipt: Receipt, updateLatest: boolean): boolean {
  delete receipt.persistenceError;
  try {
    writeReceipt(receipt, updateLatest && (!latestReceipt || latestReceipt.actionId === receipt.actionId));
    return true;
  } catch {
    receipt.persistenceError = '安装结果尚未持久化，后台将继续重试';
    return false;
  }
}

/** Completion remains retryable until both the receipt and callback acknowledgement are durable. */
export function flushPluginReceipts(): Promise<void> {
  flushRequest ??= (async () => {
    for (const [key, entry] of unsettled) {
      const { receipt, updateLatest } = entry;
      if (receipt.binding !== fingerprint()) { unsettled.delete(key); continue; }
      persistTerminal(receipt, updateLatest);
      if (!receipt.terminalReported) {
        try { receipt.terminalReported = await reportReceipt(receipt, receipt.status === 'done' ? 'done' : 'failed'); }
        catch { receipt.terminalReported = false; }
      }
      if (persistTerminal(receipt, unsettled.get(key)?.updateLatest ?? updateLatest) && receipt.terminalReported) unsettled.delete(key);
    }
  })().finally(() => { flushRequest = undefined; });
  return flushRequest;
}

/** Started after callback transport selection; recovery does not depend on visiting /devbox. */
export function startPluginRecovery(): () => void {
  try {
    readReceipt();
    for (const name of fs.readdirSync(receiptDir())) {
      if (/^[a-zA-Z0-9_-]{1,128}\.json$/.test(name) && name !== 'latest.json') {
        try { readReceipt(name.slice(0, -5)); } catch { /* A corrupt receipt must not prevent other recovery. */ }
      }
    }
  } catch { /* No operation directory on a fresh machine, or temporarily unavailable disk. */ }
  void flushPluginReceipts();
  const timer = setInterval(() => { void flushPluginReceipts(); }, 3_000);
  timer.unref();
  return () => clearInterval(timer);
}

function inspectPlugins(): Promise<PluginResult[]> {
  if (statusRequest) return statusRequest;
  const request = runPluginCli('status').then(value => validatePluginResults(value, providers)).finally(() => {
    if (statusRequest === request) statusRequest = undefined;
  });
  statusRequest = request;
  return request;
}

function receiptDir(): string { return path.join(weaconHome(), 'plugin-operations'); }
function writeReceipt(receipt: Receipt, updateLatest = true): void {
  fs.mkdirSync(receiptDir(), { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(receiptDir());
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe plugin operation directory');
  fs.chmodSync(receiptDir(), 0o700);
  for (const name of updateLatest ? [receipt.actionId, 'latest'] : [receipt.actionId]) {
    const file = path.join(receiptDir(), `${name}.json`);
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch { /* Disk recovery will retry the receipt. */ }
    }
  }
}
function readReceipt(name = 'latest'): Receipt | undefined {
  try {
    const binding = fingerprint();
    let value = name === 'latest' && latestReceipt?.binding === binding ? latestReceipt
      : unsettled.get(`${binding}:${name}`)?.receipt;
    value ??= JSON.parse(fs.readFileSync(path.join(receiptDir(), `${name}.json`), 'utf8')) as Receipt;
    if (value.binding !== binding) return undefined;
    // The per-operation file is authoritative if updating latest failed halfway through.
    if (name === 'latest' && value.status === 'running') {
      const canonical = readReceipt(value.actionId);
      if (canonical && canonical.status !== 'running') value = canonical;
    }
    if (value.status === 'running' && value.instance !== instance) {
      const operation = value.actionType === 'plugin-uninstall' ? '卸载' : '安装';
      value = { ...value, status: 'unknown', terminalReported: false, error: `${operation}期间 Agent 已重启，请重新检测，必要时重试${operation}` };
    }
    if (name === 'latest') latestReceipt = value;
    if (value.status !== 'running' && !value.terminalReported) {
      retainTerminal(value, name === 'latest');
      persistTerminal(value, name === 'latest');
      void flushPluginReceipts();
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Only the daemon environment is used, never a Task's isolated Provider Home. */
export async function runPluginCli(action: 'protocol' | 'install' | 'uninstall' | 'status' | 'reconcile' | 'inspect-installed', selected = providers): Promise<unknown> {
  const args = [fileURLToPath(new URL('../plugin-worker.js', import.meta.url)), action, ...(action === 'protocol' || action === 'reconcile' || action === 'inspect-installed' ? [] : selected)];
  let stdout: string;
  try {
    stdout = await new Promise<string>((resolve, reject) => execFile(process.execPath, args, {
      cwd: os.homedir(), env: { ...process.env, WEACON_INTERNAL_PROCESS: '1' },
      timeout: 60_000, maxBuffer: 1024 * 1024, encoding: 'utf8',
    }, (error, output, stderr) => error ? reject(Object.assign(error, { stdout: output, stderr })) : resolve(output)));
  } catch (error) {
    // The CLI returns exit 1 for partial failure, with valid per-provider JSON.
    const failure = error as { code?: number | string; stdout?: string; killed?: boolean };
    if (failure.code !== 1 || !failure.stdout || failure.killed) throw new Error('Plugin 执行失败或超时，请检查 Agent 与原生 Provider');
    stdout = failure.stdout;
  }
  try { return JSON.parse(stdout); }
  catch { throw new Error('Plugin worker 协议不兼容，请升级 weacon-agent 后重试'); }
}
export function validatePluginResults(value: unknown, selected: string[]): PluginResult[] {
  if (!Array.isArray(value) || value.length !== selected.length
    || selected.some(provider => value.filter(item => item?.provider === provider).length !== 1)
    || value.some(item => typeof item?.providerHome !== 'string' || !['ready', 'needs-trust', 'installed', 'not-installed', 'unsupported', 'failed', 'offline', 'uninstalled'].includes(item?.status))) {
    throw new Error('Plugin CLI 返回无效检测结果，请升级 weacon-cli');
  }
  return value as PluginResult[];
}

function callbackEventId(receipt: Receipt, stage: string): string {
  const bytes = crypto.createHash('sha256').update(JSON.stringify([receipt.actionType ?? 'plugin-install', receipt.binding, receipt.actionId, stage])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function reportReceipt(receipt: Receipt, stage: string): Promise<boolean> {
  const url = process.env.WEACON_URL;
  return url ? sendCallback(url, {
    eventId: callbackEventId(receipt, stage), actionId: receipt.actionId,
    actionType: receipt.actionType ?? 'plugin-install', stage, payload: { ...receipt, binding: undefined, instance: undefined, terminalReported: undefined, persistenceError: undefined,
      ...(receipt.status === 'unknown' ? { outcomeUnknown: true } : {}) },
  }) : Promise.resolve(false);
}

async function performMutation(receipt: Receipt): Promise<void> {
  const uninstall = receipt.actionType === 'plugin-uninstall';
  try {
    void reportReceipt(receipt, 'started').catch(() => {});
    const protocol = await runPluginCli('protocol') as { version?: number };
    if (protocol?.version !== 1) throw new Error('Plugin worker 协议不兼容，请升级 weacon-agent');
    receipt.results = validatePluginResults(await runPluginCli(uninstall ? 'uninstall' : 'install', receipt.providers), receipt.providers);
    const complete = receipt.results.every(result => uninstall
      ? result.status === 'uninstalled' && !result.cleanupPending
      : result.status === 'ready' || result.status === 'needs-trust');
    receipt.status = complete ? 'done' : 'failed';
  } catch (error) {
    receipt.status = 'failed';
    receipt.error = error instanceof Error ? error.message : String(error);
  } finally {
    receipt.checkedAt = new Date().toISOString();
    receipt.terminalReported = false;
    retainTerminal(receipt, true);
    persistTerminal(receipt, true);
    active = undefined;
    await flushPluginReceipts();
  }
}

export async function pluginAction(type: string, payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  try {
    if (type === 'plugin-reconcile') {
      if (payload.operation !== undefined && !['status', 'reconcile'].includes(String(payload.operation))) throw new Error('Invalid plugin reconciliation operation');
      if (active) throw new Error('已有 Plugin 操作正在执行，请等待完成');
      reconcileRequest ??= (async () => {
        const value = await runPluginCli(payload.operation === 'status' ? 'inspect-installed' : 'reconcile');
        if (!Array.isArray(value)) throw new Error('Invalid plugin reconciliation result');
        return { ok: true, type, result: { results: value, checkedAt: new Date().toISOString() } };
      })().finally(() => { reconcileRequest = undefined; });
      return await reconcileRequest;
    }
    if (type === 'plugin-status') {
      let results: PluginResult[] = [];
      while (!active) {
        // Recover before probing, and retry checks that started before a completed mutation.
        const before = readReceipt()?.actionId;
        results = await inspectPlugins();
        if (active || readReceipt()?.actionId === before) break;
      }
      const operation = active ?? readReceipt();
      return { ok: true, type, result: { results: active ? [] : results, operation: operation && { ...operation, error: operation.error ?? operation.persistenceError, binding: undefined, instance: undefined }, checkedAt: new Date().toISOString() } };
    }
    const selected = type === 'plugin-uninstall' ? providers : payload.providers;
    if (!actionId || !/^[a-zA-Z0-9_-]{1,128}$/.test(actionId) || actionId === 'latest') throw new Error('Plugin 操作需要有效 actionId');
    if (!Array.isArray(selected) || !selected.length || selected.length > 4 || selected.some(item => !providers.includes(item))) throw new Error('无效 Plugin Provider');
    const previous = readReceipt(actionId);
    if (previous) {
      if ((previous.actionType ?? 'plugin-install') !== type) throw new Error('actionId 已用于其他 Plugin 操作');
      return { ok: true, type, result: { accepted: true, actionId, status: previous.status } };
    }
    if (pluginMutationActive()) throw new Error('已有 Plugin 操作正在执行，请等待完成');
    // Recover the old latest pointer before a new operation replaces it.
    readReceipt();
    const receipt: Receipt = { actionId, ...(type === 'plugin-uninstall' ? { actionType: type } : {}),
      providers: [...new Set(selected)] as string[], binding: fingerprint(), instance, status: 'running', checkedAt: new Date().toISOString() };
    writeReceipt(receipt);
    latestReceipt = receipt;
    statusRequest = undefined;
    active = receipt;
    setImmediate(() => { void performMutation(receipt).catch(() => { active = undefined; }); });
    return { ok: true, type, result: { accepted: true, actionId, status: 'running' } };
  } catch (error) { return { ok: false, type, error: error instanceof Error ? error.message : String(error) }; }
}
