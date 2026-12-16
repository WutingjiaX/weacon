import 'server-only';
import { randomUUID } from 'node:crypto';
import { executeWeacon as execute, queryWeaconRows as query, queryOneWeaconRow as queryOne, withWeaconTransaction } from '../rds';
import { dispatchAction, getAgent, type AgentRow } from './registry';
import { getBoundAuthForAgent } from '../devbox/keys';
import { advanceDeviceUpdate, terminalUpdate, DeviceUpdatePermanentError, type DeviceUpdate, type PluginUpdateResult } from './update-flow';

interface Row { action_id: string; agent_id: string; request_payload: unknown; status: string }
interface Stored { unifiedUpdate: 1; job: DeviceUpdate; leaseUntil?: number; leaseOwner?: string }
const ACTIVE = "'updating-agent','reconnecting','updating-plugin','verifying','unknown'";
function stored(row: Row): Stored { return typeof row.request_payload === 'string' ? JSON.parse(row.request_payload) : row.request_payload as Stored; }
const workerId = randomUUID();
const runtimeKey = Symbol.for('weacon.device-update');
interface UpdateRuntime { busy: boolean; timer?: NodeJS.Timeout }
type RuntimeGlobal = typeof globalThis & { [runtimeKey]?: UpdateRuntime };
const runtime = () => (globalThis as RuntimeGlobal)[runtimeKey] ??= { busy: false };

function inner(reply: Awaited<ReturnType<typeof dispatchAction>>): { ok?: boolean; result?: Record<string, unknown>; error?: string } {
  return (reply.body ?? {}) as { ok?: boolean; result?: Record<string, unknown>; error?: string };
}
function pluginResults(value: unknown): PluginUpdateResult[] {
  if (!Array.isArray(value) || value.some(item => !['claude-code', 'codex', 'traex', 'pi'].includes(item?.provider)
    || typeof item?.providerHome !== 'string' || typeof item?.status !== 'string')) throw new Error('插件升级返回无效结果');
  return value as PluginUpdateResult[];
}
async function reconcilePlugins(job: DeviceUpdate, phase = 'plugins'): Promise<PluginUpdateResult[]> {
  const reply = await dispatchAction(job.agentId, { type: 'plugin-reconcile', payload: { operation: phase === 'verify' ? 'status' : 'reconcile' } }, {
    actionId: `${job.actionId}-${phase}-${job.attempt ?? 0}`, persist: false, timeoutMs: 70_000, affectsCircuitBreaker: false,
  });
  const body = inner(reply);
  if (!reply.ok || !body.ok) throw new Error(body.error || '插件升级未确认，将继续重试');
  return pluginResults(body.result?.results);
}
async function advance(job: DeviceUpdate, recoveringAgentUpdate: boolean): Promise<DeviceUpdate> {
  const agent = await getAgent(job.agentId);
  if (!agent || agent.owner_sso_id !== job.ownerSsoId) return { ...job, stage: 'failed', outcome: 'failed', error: 'DevBox 归属已变化或已删除，停止更新' };
  if (['updating-plugin', 'verifying'].includes(job.stage) && agent.version !== job.targetVersion) return { ...job, stage: 'reconnecting', error: 'Agent 版本变化，重新检查目标版本' };
  return advanceDeviceUpdate(job, {
    async update(current) {
      const engineActionId = `${current.actionId}-engine`;
      let result: Record<string, unknown> | undefined;
      if (recoveringAgentUpdate) {
        const reply = await dispatchAction(current.agentId, { type: 'update-agent', payload: {
          operation: 'status', updateActionId: engineActionId,
        } }, { persist: false, timeoutMs: 5_000, affectsCircuitBreaker: false });
        const body = inner(reply);
        const receipt = body.result?.receipt as { actionId?: string; targetVersion?: string; outcome?: Record<string, unknown> } | undefined;
        if (!reply.ok || body.ok !== true || receipt?.actionId !== engineActionId || receipt.targetVersion !== current.targetVersion) {
          return { accepted: false, uncertain: true };
        }
        const { ok, error, ...outcome } = receipt.outcome ?? {};
        if (ok === false) return { accepted: false, error: typeof error === 'string' ? error : undefined };
        if (ok !== true) return { accepted: false, uncertain: true };
        result = outcome;
      } else {
        const auth = await getBoundAuthForAgent(current.agentId);
        if (!auth) return { accepted: false, error: '设备绑定凭据不可用' };
        const reply = await dispatchAction(current.agentId, { type: 'update-agent', payload: {
          weaconUrl: current.weaconUrl, auth, targetVersion: current.targetVersion,
        } }, { actionId: engineActionId, persist: false, timeoutMs: 220_000 });
        const body = inner(reply);
        if (!reply.ok || body.ok !== true) return { accepted: false, error: body.error,
          uncertain: !reply.notDispatched && (body.ok !== false || body.result?.outcomeUnknown === true) };
        result = body.result;
      }
      const sourceInstanceId = result?.sourceInstanceId;
      const baseline = typeof sourceInstanceId === 'string' && sourceInstanceId ? sourceInstanceId : current.agentInstanceBeforeRestart;
      if (result?.restartRequired === true && !baseline) return { accepted: false, uncertain: true };
      return { accepted: true, result, agentInstanceBeforeRestart: result?.restartRequired === true ? baseline : undefined };
    },
    async ready(current) {
      if (agent.status !== 'online' || agent.version !== current.targetVersion) return false;
      if (current.agentInstanceBeforeRestart && (!agent.instance_id || agent.instance_id === current.agentInstanceBeforeRestart)) return false;
      const ping = await dispatchAction(current.agentId, { type: 'ping' }, { persist: false, timeoutMs: 5_000 });
      if (!ping.ok || !inner(ping).ok) return false;
      const caps = await dispatchAction(current.agentId, { type: 'aiagent-capabilities' }, { persist: false, timeoutMs: 20_000 });
      if (!caps.ok || !inner(caps).ok) return false;
      if (inner(caps).result?.pluginReconcile !== 1) throw new DeviceUpdatePermanentError('Agent 已更新，但目标版本缺少插件升级能力，请检查 stable 版本');
      return true;
    },
    plugins: job => reconcilePlugins(job),
    // Reconcile checks current resources and trust without rewriting unchanged definitions.
    verify: job => reconcilePlugins(job, 'verify'),
  });
}

async function settle(row: Row): Promise<void> {
  const claimed = await withWeaconTransaction(async tx => {
    const current = await tx.queryOne<Row>('SELECT * FROM weacon_action_dispatches WHERE action_id = ? FOR UPDATE', [row.action_id]);
    if (!current) return null;
    const data = stored(current);
    if (data.unifiedUpdate !== 1 || terminalUpdate(data.job.stage) || (data.leaseUntil ?? 0) > Date.now()) return null;
    const recoveringAgentUpdate = data.job.awaitingAgentReceipt === true
      || (data.job.stage === 'updating-agent' && (data.job.attempt ?? 0) > 0);
    if (data.job.stage === 'updating-agent') {
      if (!recoveringAgentUpdate) {
        const agent = await tx.queryOne<Pick<AgentRow, 'instance_id'>>('SELECT instance_id FROM weacon_agents WHERE agent_id = ?', [data.job.agentId]);
        data.job.agentInstanceBeforeRestart = agent?.instance_id ?? undefined;
      }
      data.job.awaitingAgentReceipt = true;
    }
    data.job.attempt = (data.job.attempt ?? 0) + 1;
    data.job.startedAt ??= Date.now();
    data.leaseUntil = Date.now() + 270_000;
    data.leaseOwner = workerId;
    await tx.execute('UPDATE weacon_action_dispatches SET request_payload = ? WHERE action_id = ?', [JSON.stringify(data), row.action_id]);
    return { ...data, recoveringAgentUpdate };
  });
  if (!claimed) return;
  let next: DeviceUpdate;
  try { next = await advance(claimed.job, claimed.recoveringAgentUpdate); }
  catch (error) {
    next = { ...claimed.job, ...(error instanceof DeviceUpdatePermanentError ? { stage: 'failed' as const, outcome: 'failed' as const } : {}),
      error: error instanceof Error ? error.message : String(error) };
  }
  if (next.stage !== claimed.job.stage || next.error !== claimed.job.error) next.history = [...(claimed.job.history ?? []), { stage: next.stage, at: Date.now(), error: next.error }].slice(-40);
  await withWeaconTransaction(async tx => {
    const current = await tx.queryOne<Row>('SELECT * FROM weacon_action_dispatches WHERE action_id = ? FOR UPDATE', [row.action_id]);
    if (!current || stored(current).leaseOwner !== workerId) return;
    const retry = next.stage === 'unknown' && next.awaitingAgentReceipt ? { leaseUntil: Date.now() + 60_000 } : {};
    await tx.execute(`UPDATE weacon_action_dispatches SET status = ?, request_payload = ?, response_body = ?, error = ? WHERE action_id = ?`,
      [next.stage, JSON.stringify({ unifiedUpdate: 1, job: next, ...retry }), JSON.stringify(next), next.error ?? null, row.action_id]);
    if (terminalUpdate(next.stage)) {
      const title = next.stage === 'failed' ? 'DevBox 更新失败' : next.outcome === 'success' ? 'Agent 与 Weacon Plugin 更新完成'
        : next.outcome === 'needs-action' ? '更新完成，插件需要确认信任' : 'Agent 已更新，插件部分失败';
      await tx.execute(`INSERT INTO weacon_notifications (owner_sso_id, agent_id, action_id, action_type, stage, title, ok)
        SELECT ?, ?, ?, 'update-agent', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM weacon_notifications WHERE action_id = ? AND action_type = 'update-agent')`,
        [next.ownerSsoId, next.agentId, next.actionId, next.stage, title, next.stage === 'done' && next.outcome !== 'partial-failure' ? 1 : 0, next.actionId]);
    }
  });
}

async function tick(): Promise<void> {
  const state = runtime();
  if (state.busy) return;
  state.busy = true;
  try {
    const rows = await query<Row>(`SELECT action_id, agent_id, status, request_payload FROM weacon_action_dispatches
      WHERE status IN (${ACTIVE}) AND action_type = 'update-agent' AND JSON_EXTRACT(request_payload, '$.unifiedUpdate') = 1
        AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.leaseUntil')) AS UNSIGNED), 0) <= ?
      ORDER BY updated_at LIMIT 30`, [Date.now()]);
    // A single fair queue bounds concurrent machine updates, including Update All.
    await Promise.allSettled(rows.slice(0, 3).map(settle));
  } catch (error) { console.warn('[weacon] device update recovery:', error instanceof Error ? error.message : String(error)); }
  finally { state.busy = false; }
}
export function startDeviceUpdateRuntime(): void {
  const state = runtime();
  if (state.timer) return;
  state.timer = setInterval(() => { void tick(); }, 5_000);
  state.timer.unref();
  void tick();
}

export async function hasPendingDeviceUpdate(agentId: string): Promise<boolean> {
  return Boolean(await queryOne<Row>(`SELECT action_id FROM weacon_action_dispatches WHERE agent_id = ? AND action_type = 'update-agent'
    AND status IN (${ACTIVE}) AND JSON_EXTRACT(request_payload, '$.unifiedUpdate') = 1 LIMIT 1`, [agentId]));
}
export async function requestDeviceUpdate(agent: AgentRow, targetVersion: string, weaconUrl: string): Promise<DeviceUpdate> {
  const job = await withWeaconTransaction(async tx => {
    const current = await tx.queryOne<AgentRow>('SELECT * FROM weacon_agents WHERE agent_id = ? FOR UPDATE', [agent.agent_id]);
    if (!current || current.owner_sso_id !== agent.owner_sso_id) throw new Error('DevBox 归属已变化');
    const pending = await tx.queryOne<Row>(`SELECT * FROM weacon_action_dispatches WHERE agent_id = ? AND action_type = 'update-agent'
      AND status IN (${ACTIVE}) AND JSON_EXTRACT(request_payload, '$.unifiedUpdate') = 1 ORDER BY created_at DESC LIMIT 1`, [agent.agent_id]);
    if (pending && stored(pending).job.stage !== 'unknown') return stored(pending).job;
    if (pending) {
      const previous = { ...stored(pending).job, stage: 'failed', outcome: 'failed', error: '原任务结果未确认，已由用户重新发起的更新替代' };
      await tx.execute("UPDATE weacon_action_dispatches SET status = 'failed', request_payload = ?, response_body = ?, error = ? WHERE action_id = ?",
        [JSON.stringify({ unifiedUpdate: 1, job: previous }), JSON.stringify(previous), previous.error, pending.action_id]);
    }
    const restart = await tx.queryOne<Row>("SELECT action_id FROM weacon_action_dispatches WHERE agent_id = ? AND action_type = 'restart-agent' AND status NOT IN ('done','failed') LIMIT 1", [agent.agent_id]);
    if (restart) throw new Error('DevBox 正在重启，请等待完成');
    const value: DeviceUpdate = { actionId: randomUUID(), agentId: agent.agent_id, ownerSsoId: agent.owner_sso_id!,
      targetVersion, weaconUrl, stage: 'updating-agent', createdAt: Date.now(), history: [{ stage: 'updating-agent', at: Date.now() }] };
    await tx.execute(`INSERT INTO weacon_action_dispatches (action_id, agent_id, action_type, status, request_payload)
      VALUES (?, ?, 'update-agent', ?, ?)`, [value.actionId, value.agentId, value.stage, JSON.stringify({ unifiedUpdate: 1, job: value })]);
    return value;
  });
  startDeviceUpdateRuntime();
  return job;
}
export async function getDeviceUpdate(agentId: string, actionId?: string): Promise<DeviceUpdate | null> {
  const row = await queryOne<Row>(`SELECT * FROM weacon_action_dispatches WHERE agent_id = ? AND action_type = 'update-agent'
    AND JSON_EXTRACT(request_payload, '$.unifiedUpdate') = 1 ${actionId ? 'AND action_id = ?' : ''} ORDER BY created_at DESC LIMIT 1`, actionId ? [agentId, actionId] : [agentId]);
  if (row) startDeviceUpdateRuntime();
  return row ? stored(row).job : null;
}
