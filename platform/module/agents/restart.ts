import 'server-only';
import { randomUUID } from 'node:crypto';
import { executeWeacon as execute, queryWeaconRows as query, queryOneWeaconRow as queryOne, withWeaconTransaction } from '../rds';
import { ensureRestartQuerySchema } from '../rds/schema';
import { composeNotificationTitle, dispatchAction, getAgent, type AgentRow } from './registry';

interface RestartRow {
  action_id: string;
  agent_id: string;
  status: string;
  request_payload: unknown;
  error: string | null;
  age_seconds: number;
  codex_version?: string | null;
  codex_not_installed?: number | null;
}

export interface RestartState {
  actionId: string;
  status: 'restarting' | 'reconnecting' | 'done' | 'failed' | 'unknown';
  error: string | null;
  updateCodex?: boolean;
  codexVersion?: string;
  codexNotInstalled?: boolean;
  codexUpdateUnsupported?: boolean;
}

function requestData(row: RestartRow): { instanceId?: string; notificationWritten?: number; updateCodex?: boolean; codexUpdateUnsupported?: boolean } {
  return (typeof row.request_payload === 'string' ? JSON.parse(row.request_payload) : row.request_payload) ?? {};
}

function baseline(row: RestartRow): string | null {
  return requestData(row).instanceId ?? null;
}

function state(row: RestartRow): RestartState {
  const status = ['done', 'failed', 'unknown', 'reconnecting'].includes(row.status)
    ? row.status as RestartState['status'] : 'restarting';
  const request = requestData(row);
  return { actionId: row.action_id, status, error: row.error,
    ...(request.updateCodex ? { updateCodex: true } : {}),
    ...(request.codexUpdateUnsupported ? { codexUpdateUnsupported: true } : {}),
    ...(status === 'done' && row.codex_version ? { codexVersion: row.codex_version } : {}),
    ...(status === 'done' && row.codex_not_installed === 1 ? { codexNotInstalled: true } : {}),
  };
}

async function finish(row: RestartRow, agent: AgentRow | null, ok: boolean, error?: string, codex?: Pick<RestartState, 'codexVersion' | 'codexNotInstalled'>): Promise<RestartState> {
  // The action row is also the durable notification retry marker. A rollback
  // keeps it non-terminal; an uncertain commit is safe to retry under this lock.
  const outcome = await withWeaconTransaction(async (tx) => {
    const current = await tx.queryOne<RestartRow>(
      `SELECT *, ${CODEX_RESULT_FIELDS} FROM weacon_action_dispatches WHERE action_id = ? FOR UPDATE`, [row.action_id],
    );
    if (!current) throw new Error('restart action disappeared');
    const terminal = current.status === 'done' || current.status === 'failed';
    const outcome = terminal ? state(current) : { ...state({ ...current, status: ok ? 'done' : 'failed', error: error ?? null }), ...codex };
    if (!terminal) {
      await tx.execute(
        `UPDATE weacon_action_dispatches SET status = ?, response_body = ?, error = ? WHERE action_id = ?`,
        [outcome.status, JSON.stringify(ok ? { instanceId: agent?.instance_id, reconnected: true, ...codex, codexUpdateUnsupported: outcome.codexUpdateUnsupported } : { error }), outcome.error, row.action_id],
      );
    }
    await tx.execute(
      `INSERT INTO weacon_notifications (owner_sso_id, agent_id, action_id, action_type, stage, title, ok)
       SELECT a.owner_sso_id, a.agent_id, ?, 'restart-agent', ?, ?, ? FROM weacon_agents a
        WHERE a.agent_id = ? AND a.owner_sso_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM weacon_notifications n
            WHERE n.action_id = ? AND n.action_type = 'restart-agent' AND n.stage = ?)`,
      [row.action_id, outcome.status, composeNotificationTitle('restart-agent', outcome.status, {}),
        outcome.status === 'done' ? 1 : 0, row.agent_id, row.action_id, outcome.status],
    );
    await tx.execute(
      `UPDATE weacon_action_dispatches SET request_payload = JSON_SET(COALESCE(request_payload, JSON_OBJECT()), '$.notificationWritten', 1)
       WHERE action_id = ?`, [row.action_id],
    );
    return outcome;
  });
  stopRestartMonitor(row.action_id);
  return outcome;
}

interface RestartResult {
  ok?: boolean;
  error?: string;
  result?: { outcomeUnknown?: boolean; receipt?: { actionId?: string; status?: string; current?: boolean; error?: string; codexVersion?: unknown; codexNotInstalled?: unknown } | null };
}

const LATEST_ORDER = 'restart_pending DESC, restart_sequence DESC, created_at DESC, action_id DESC';
const CODEX_RESULT_FIELDS = `JSON_UNQUOTE(JSON_EXTRACT(response_body, '$.codexVersion')) AS codex_version,
  JSON_UNQUOTE(JSON_EXTRACT(response_body, '$.codexNotInstalled')) = 'true' AS codex_not_installed`;
// Schema-gated index hints keep these LIMIT queries bounded even with stale statistics.
const RESTART_FIELDS = `action_id, agent_id, status, request_payload, error, ${CODEX_RESULT_FIELDS},
  TIMESTAMPDIFF(SECOND, created_at, CURRENT_TIMESTAMP) AS age_seconds`;
const RECOVERY_PAGE_SIZE = 100;

export async function reconcileRestart(row: RestartRow): Promise<RestartState> {
  const agent = await getAgent(row.agent_id);
  if (!agent) { stopRestartMonitor(row.action_id); return state(row); }
  if (row.status === 'done' || row.status === 'failed') {
    if (requestData(row).notificationWritten !== 1) return finish(row, agent, row.status === 'done', row.error ?? undefined);
    stopRestartMonitor(row.action_id);
    return state(row);
  }
  // Read the receipt keyed by THIS action from the supervising CLI. A new
  // Agent instance alone can be caused by a watchdog or a concurrent Update.
  const status = await dispatchAction(row.agent_id,
    { type: 'restart-agent', payload: { operation: 'status', restartActionId: row.action_id } },
    { persist: false, timeoutMs: 3_000 });
  const statusBody = status.body as RestartResult | null;
  const receipt = status.ok && statusBody?.ok === true ? statusBody.result?.receipt : null;
  if (receipt?.actionId === row.action_id) {
    if (receipt.status === 'failed') return finish(row, agent, false, receipt.error ?? 'CLI 重启进程失败');
    if (receipt.status === 'done' && receipt.current === true && agent?.instance_id && agent.instance_id !== baseline(row)) {
      const codexVersion = typeof receipt.codexVersion === 'string'
        && /^\d+\.\d+\.\d+(?:-[a-z0-9-]+(?:\.[a-z0-9-]+)*)?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.test(receipt.codexVersion)
        ? receipt.codexVersion : undefined;
      const codexNotInstalled = receipt.codexNotInstalled === true;
      const request = requestData(row);
      if (request.updateCodex && !request.codexUpdateUnsupported && Boolean(codexVersion) === codexNotInstalled) {
        return finish(row, agent, false, '重启回执缺少有效的 Codex 版本或未安装状态，无法确认检查结果');
      }
      const codex = codexVersion ? { codexVersion } : codexNotInstalled ? { codexNotInstalled: true } : undefined;
      const ping = await dispatchAction(row.agent_id, { type: 'ping' }, { persist: false, timeoutMs: 3_000 });
      if (ping.ok && (ping.body as { ok?: boolean } | null)?.ok === true) return finish(row, agent, true, undefined, codex);
      row.status = 'reconnecting';
    }
  }
  // Reverse transports may acknowledge the queue before the action returns.
  // Their eventual rejection is authoritative; acceptance is still not success.
  if (agent?.transport_mode === 'reverse-sse' || agent?.transport_mode === 'reverse-ws') {
    const table = agent.transport_mode === 'reverse-ws' ? 'weacon_ws_actions' : 'weacon_reverse_actions';
    const delivery = await queryOne<{ status: string; response_body: unknown; error: string | null }>(
      `SELECT status, response_body, error FROM ${table} WHERE agent_id = ? AND action_id = ?`,
      [row.agent_id, row.action_id],
    );
    const body = (typeof delivery?.response_body === 'string' ? JSON.parse(delivery.response_body) : delivery?.response_body) as RestartResult | null;
    if ((delivery?.status === 'failed' || body?.ok === false) && !body?.result?.outcomeUnknown) {
      row.status = 'failed';
      row.error = body?.error ?? delivery?.error ?? '重启请求被拒绝';
      return finish(row, agent, false, row.error);
    }
  }
  if (row.age_seconds >= 120) {
    row.status = 'unknown';
    row.error = '暂未确认重启结果，请使用 Reconnect 检查开发机；CLI 日志：~/.weacon/weacon-cli.log';
  }
  if (row.status === 'unknown' || row.status === 'reconnecting') {
    await execute(
      `UPDATE weacon_action_dispatches SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP
       WHERE action_id = ? AND status NOT IN ('done', 'failed')`, [row.status, row.error, row.action_id],
    );
    const current = await queryOne<RestartRow>('SELECT * FROM weacon_action_dispatches WHERE action_id = ?', [row.action_id]);
    return state(current ?? row);
  }
  return state(row);
}

export async function getRestartState(agentId: string, actionId?: string): Promise<RestartState | null> {
  await ensureRestartQuerySchema();
  const row = await queryOne<RestartRow>(
    `SELECT ${RESTART_FIELDS}
       FROM weacon_action_dispatches ${actionId ? '' : 'FORCE INDEX (idx_restart_latest)'}
       WHERE agent_id = ? AND action_type = 'restart-agent'
       ${actionId ? 'AND action_id = ?' : `ORDER BY ${LATEST_ORDER}`} LIMIT 1`, actionId ? [agentId, actionId] : [agentId],
  );
  if (!row) return null;
  if ((row.status !== 'done' && row.status !== 'failed') || requestData(row).notificationWritten !== 1) {
    monitorRestart(row);
  }
  return reconcileRestart(row);
}

/** Pending/uncertain restarts must settle before another lifecycle operation. */
export async function hasPendingRestart(agentId: string): Promise<boolean> {
  await getRestartState(agentId);
  return Boolean(await queryOne<{ action_id: string }>(
    `SELECT action_id FROM weacon_action_dispatches FORCE INDEX (idx_restart_latest)
      WHERE agent_id = ? AND action_type = 'restart-agent'
      AND restart_pending = 1 LIMIT 1`, [agentId],
  ));
}

export async function requestRestart(agent: AgentRow, updateCodex = false): Promise<RestartState> {
  await ensureRestartQuerySchema();
  const existing = await getRestartState(agent.agent_id);
  if (existing && existing.status !== 'done' && existing.status !== 'failed') {
    if (updateCodex && !existing.updateCodex) throw new Error('普通 Restart 正在进行，请完成后再更新 Codex');
    return existing;
  }
  if (!agent.instance_id) throw new Error('Agent 未上报实例标识，请先升级 Agent');
  // Probe both the Agent action and the RUNNING CLI, not just package versions.
  const probe = await dispatchAction(agent.agent_id, { type: 'restart-agent', payload: { operation: 'probe' } }, { persist: false });
  if (!probe.ok) throw new Error('无法连接开发机以确认 Restart 能力，请先 Ping 或 Reconnect');
  if (probe.status === 202) throw new Error('Restart 能力探测尚未完成，请稍后重试');
  const capabilities = (probe.body as { result?: { supported?: boolean; updateCodexSupported?: boolean } } | null)?.result;
  if (!capabilities?.supported) {
    throw new Error('当前 Agent/CLI 不支持 Restart，请升级 weacon-agent、weacon-cli，并手动 stop/start 一次');
  }
  const codexUpdateUnsupported = updateCodex && !capabilities.updateCodexSupported;
  const reserved = await withWeaconTransaction(async (tx) => {
    const current = await tx.queryOne<AgentRow>('SELECT * FROM weacon_agents WHERE agent_id = ? FOR UPDATE', [agent.agent_id]);
    if (!current || current.owner_sso_id !== agent.owner_sso_id) throw new Error('DevBox 不存在');
    const updating = await tx.queryOne<{ action_id: string }>("SELECT action_id FROM weacon_action_dispatches WHERE agent_id = ? AND action_type = 'update-agent' AND status IN ('updating-agent','reconnecting','updating-plugin','verifying','unknown') AND JSON_EXTRACT(request_payload, '$.unifiedUpdate') = 1 LIMIT 1", [agent.agent_id]);
    if (updating) throw new Error('DevBox 正在更新，请等待完成');
    const pending = await tx.queryOne<RestartRow>(
      `SELECT ${RESTART_FIELDS}
       FROM weacon_action_dispatches FORCE INDEX (idx_restart_latest)
       WHERE agent_id = ? AND action_type = 'restart-agent'
       AND restart_pending = 1 ORDER BY ${LATEST_ORDER} LIMIT 1`, [agent.agent_id],
    );
    if (pending) {
      if (updateCodex && !requestData(pending).updateCodex) throw new Error('普通 Restart 正在进行，请完成后再更新 Codex');
      return { row: pending, created: false };
    }
    const previous = await tx.queryOne<{ sequence: number | string | null }>(
      `SELECT restart_sequence AS sequence FROM weacon_action_dispatches FORCE INDEX (idx_restart_sequence)
       WHERE agent_id = ? AND action_type = 'restart-agent' ORDER BY restart_sequence DESC LIMIT 1`, [agent.agent_id],
    );
    const row: RestartRow = {
      action_id: randomUUID(), agent_id: agent.agent_id, status: 'restarting',
      request_payload: {
        instanceId: current.instance_id,
        sequence: Number(previous?.sequence ?? 0) + 1,
        ...(updateCodex ? { updateCodex: true } : {}),
        ...(codexUpdateUnsupported ? { codexUpdateUnsupported: true } : {}),
      }, error: null, age_seconds: 0,
    };
    await tx.execute(
      `INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type, status, request_payload)
       VALUES (?, ?, 'restart-agent', 'restarting', ?)`,
      [row.action_id, row.agent_id, JSON.stringify(row.request_payload)],
    );
    return { row, created: true };
  });
  monitorRestart(reserved.row);
  if (!reserved.created) return state(reserved.row);
  const { row } = reserved;
  try {
    const result = await dispatchAction(agent.agent_id, { type: 'restart-agent', ...(updateCodex && !codexUpdateUnsupported ? { payload: { updateCodex: true } } : {}) }, { actionId: row.action_id, persist: false });
    const body = result.body as RestartResult | null;
    if (result.notDispatched || (body?.ok === false && !body.result?.outcomeUnknown)) {
      row.status = 'failed';
      row.error = body?.error ?? '重启请求未发送';
      return finish(row, agent, false, row.error);
    }
    // A transport timeout/reset is ambiguous: keep monitoring the new instance.
  } catch (error) {
    console.warn('[weacon] restart dispatch outcome unknown:', error instanceof Error ? error.message : String(error));
  }
  return state(row);
}

const RUNTIME = Symbol.for('weacon.agent-restart-runtime');
interface RestartMonitor { timer?: NodeJS.Timeout }
interface RestartRuntime {
  monitors: Map<string, RestartMonitor>;
  ready: Map<string, () => Promise<void>>;
  active: number;
  discoveries: Map<string, { pending: boolean; nextAt: number }>;
  recoveryStarted?: boolean;
  recoveryTimer?: NodeJS.Timeout;
}
type RuntimeGlobal = typeof globalThis & { [RUNTIME]?: RestartRuntime };
function restartRuntime(): RestartRuntime {
  return (globalThis as RuntimeGlobal)[RUNTIME] ??= { monitors: new Map(), ready: new Map(), active: 0, discoveries: new Map() };
}

function stopRestartMonitor(actionId: string): void {
  const runtime = (globalThis as RuntimeGlobal)[RUNTIME];
  const monitor = runtime?.monitors.get(actionId);
  if (monitor?.timer) clearTimeout(monitor.timer);
  runtime?.monitors.delete(actionId);
  runtime?.ready.delete(actionId);
}

/** One fair process-wide queue preserves the original five-check background limit. */
function drainRestartChecks(runtime: RestartRuntime): void {
  while (runtime.active < 5 && runtime.ready.size) {
    const [actionId, check] = runtime.ready.entries().next().value!;
    runtime.ready.delete(actionId);
    if (!runtime.monitors.has(actionId)) continue;
    runtime.active += 1;
    void check().finally(() => {
      runtime.active -= 1;
      drainRestartChecks(runtime);
    });
  }
}

/** Poll only a known operation; no periodic history discovery or sorting. */
function monitorRestart(input: Pick<RestartRow, 'action_id' | 'agent_id' | 'status'>): void {
  const runtime = restartRuntime();
  if (runtime.monitors.has(input.action_id)) return;
  const monitor: RestartMonitor = {};
  runtime.monitors.set(input.action_id, monitor);
  const schedule = (status: string) => {
    if (runtime.monitors.get(input.action_id) !== monitor) return;
    monitor.timer = setTimeout(() => {
      runtime.ready.set(input.action_id, tick);
      drainRestartChecks(runtime);
    }, status === 'unknown' ? 60_000 : 5_000);
    monitor.timer.unref();
  };
  let status = input.status;
  const tick = async () => {
    try {
      const row = await queryOne<RestartRow>(
        `SELECT ${RESTART_FIELDS}
         FROM weacon_action_dispatches WHERE action_id = ? AND agent_id = ? AND action_type = 'restart-agent'`,
        [input.action_id, input.agent_id],
      );
      if (!row) { runtime.monitors.delete(input.action_id); return; }
      status = row.status;
      const result = await reconcileRestart(row);
      status = result.status;
      if (status === 'done' || status === 'failed') {
        runtime.monitors.delete(input.action_id);
        return;
      }
    } catch (error) {
      console.warn('[weacon] restart reconciliation failed:', error instanceof Error ? error.message : String(error));
    }
    schedule(status);
  };
  schedule(input.status);
}

/** Authenticated heartbeats discover work accepted by another live process.
 * Throttle discovery per agent, but retry failed discovery on the next heartbeat.
 * It reads only pending IDs for this agent, without JSON predicates or sorting.
 */
export function resumeAgentRestarts(agentId: string): void {
  const runtime = restartRuntime();
  const previous = runtime.discoveries.get(agentId);
  if (previous && (previous.pending || previous.nextAt > Date.now())) return;
  const discovery = { pending: true, nextAt: 0 };
  runtime.discoveries.set(agentId, discovery);
  const discover = async () => {
    try {
      await ensureRestartQuerySchema();
      const rows = await query<Pick<RestartRow, 'action_id' | 'agent_id' | 'status'>>(
        `SELECT action_id, agent_id, status FROM weacon_action_dispatches FORCE INDEX (idx_restart_latest)
         WHERE agent_id = ? AND action_type = 'restart-agent' AND restart_pending = 1`,
        [agentId],
      );
      for (const row of rows) monitorRestart(row);
      discovery.nextAt = Date.now() + 60_000;
    } catch (error) {
      runtime.discoveries.delete(agentId);
      console.warn('[weacon] restart discovery failed:', error instanceof Error ? error.message : String(error));
    } finally { discovery.pending = false; }
  };
  void discover();
}

/** One recovery pass per process restores durable work after a Platform restart. */
export function startRestartRuntime(): void {
  const runtime = restartRuntime();
  if (runtime.recoveryStarted) return;
  runtime.recoveryStarted = true;
  const recover = async () => {
    try {
      await ensureRestartQuerySchema();
      let cursor: string | undefined;
      while (true) {
        const rows = await query<Pick<RestartRow, 'action_id' | 'agent_id' | 'status'>>(
          `SELECT action_id, agent_id, status FROM weacon_action_dispatches FORCE INDEX (idx_restart_recovery)
           WHERE action_type = 'restart-agent' AND restart_needs_check = 1
             ${cursor === undefined ? '' : 'AND action_id > ?'} ORDER BY action_id LIMIT ${RECOVERY_PAGE_SIZE}`,
          cursor === undefined ? [] : [cursor],
        );
        for (const row of rows) monitorRestart(row);
        if (rows.length < RECOVERY_PAGE_SIZE) break;
        cursor = rows[rows.length - 1].action_id;
      }
    } catch (error) {
      console.warn('[weacon] restart recovery failed:', error instanceof Error ? error.message : String(error));
      // Retry a failed recovery, but never rescan history after a successful pass.
      runtime.recoveryTimer = setTimeout(() => { void recover(); }, 60_000);
      runtime.recoveryTimer.unref();
    }
  };
  void recover();
}
