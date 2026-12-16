import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { dispatchAction, getAgent, recordActionOutcome } from '@/module/agents/registry';
import { getBoundAuthForAgent } from '@/module/devbox/keys';
import { getAgentRelease } from '@/module/super-admin';
import { canUseDevbox } from '@/module/agents/access';
import { requestDeviceUpdate, hasPendingDeviceUpdate } from '@/module/agents/update';
import { hasPendingRestart, requestRestart } from '@/module/agents/restart';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
const BROWSER_ACTIONS = new Set([
  'aiagent-capabilities',
  'plugin-status',
  'plugin-install',
  'plugin-uninstall',
  'ping',
  'port-kill',
  'port-list',
  'repo-clone',
  'repo-delete',
  'repo-link',
  'repo-list',
  'repo-scan',
  'repo-unlink',
  'shutdown',
  'update-agent',
  'restart-agent',
]);
const SHARED_BROWSER_ACTIONS = new Set([
  'aiagent-capabilities',
  'ping',
  'port-list',
  'repo-clone',
  'repo-link',
  'repo-list',
  'repo-scan',
]);

/** Public platform URL as seen by the caller/reverse proxy, including basePath. */
function weaconUrlForRequest(req: Request): string {
  const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || req.headers.get('host')?.trim() || new URL(req.url).host;
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const fallbackProto = new URL(req.url).protocol.replace(/:$/, '');
  const proto = forwardedProto === 'http' || forwardedProto === 'https' ? forwardedProto : fallbackProto;
  return `${proto}://${host}${BASE_PATH}`.replace(/\/+$/, '');
}

// POST /api/agents/[id]/action — forward an action to the agent's /action endpoint.
// Body: { type, payload? }
export async function POST(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  try {
    const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
    const identity = token ? parseSession(token) : null;
    if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
    const agent = await getAgent(params.id);
    if (!agent || !(await canUseDevbox(params.id, identity))) {
      return NextResponse.json({ ok: false, error: 'DevBox 不存在' }, { status: 404 });
    }
    const body = (await req.json().catch(() => ({}))) as { type?: string; payload?: unknown };
    if (!body.type) {
      return NextResponse.json({ ok: false, error: 'missing action "type"' }, { status: 400 });
    }
    if (!BROWSER_ACTIONS.has(body.type)) {
      return NextResponse.json({ ok: false, error: `browser action is not allowed: ${body.type}` }, { status: 403 });
    }
    if (agent.owner_sso_id !== identity.ssoId && !SHARED_BROWSER_ACTIONS.has(body.type)) {
      return NextResponse.json({ ok: false, error: '共享 DevBox 仅允许使用，不能修改机器配置' }, { status: 403 });
    }
    const pluginMutation = body.type === 'plugin-install' || body.type === 'plugin-uninstall';
    if (body.type === 'plugin-install') {
      const payload = body.payload as { providers?: unknown } | undefined;
      if (!Array.isArray(payload?.providers) || !payload.providers.length || payload.providers.length > 4
        || payload.providers.some((provider) => !['claude-code', 'codex', 'traex', 'pi'].includes(provider))) {
        return NextResponse.json({ ok: false, error: '请选择支持的 Plugin Provider' }, { status: 400 });
      }
      body.payload = { providers: [...new Set(payload.providers)] };
    } else if (body.type === 'plugin-uninstall') {
      body.payload = undefined;
    }
    if ((body.type === 'restart-agent' || body.type === 'shutdown' || pluginMutation) && await hasPendingDeviceUpdate(params.id)) {
      return NextResponse.json({ ok: false, error: 'DevBox 正在更新，请等待完成' }, { status: 409 });
    }
    if (body.type === 'restart-agent') {
      const updateCodex = (body.payload as { updateCodex?: unknown } | undefined)?.updateCodex;
      if (updateCodex !== undefined && typeof updateCodex !== 'boolean') {
        return NextResponse.json({ ok: false, error: 'invalid updateCodex flag' }, { status: 400 });
      }
      const restart = await requestRestart(agent, updateCodex === true);
      return NextResponse.json({ ok: true, restart, actionId: restart.actionId }, { status: 202 });
    }
    if ((body.type === 'update-agent' || body.type === 'shutdown' || pluginMutation) && await hasPendingRestart(params.id)) {
      return NextResponse.json({ ok: false, error: 'DevBox 正在重启或结果尚未确认，请先完成重连' }, { status: 409 });
    }
    // Repair the daemon's in-memory connection options on every platform-driven
    // update. Client-provided values are deliberately ignored: the URL comes
    // from this request and auth comes from the consumed key bound to agent_id.
    let actionPayload = body.payload;
    if (body.type === 'update-agent') {
      const auth = await getBoundAuthForAgent(params.id);
      if (!auth) {
        return NextResponse.json(
          { ok: false, error: `no bound auth key for agent: ${params.id}` },
          { status: 409 },
        );
      }
      const release = await getAgentRelease();
      const update = await requestDeviceUpdate(agent, release.target_version, weaconUrlForRequest(req));
      return NextResponse.json({ ok: true, actionId: update.actionId, body: { ok: true, result: { update, to: update.targetVersion } } }, { status: 202 });
    }

    // update-agent installs a package then waits — give it more headroom than
    // the default action timeout (agent side waits up to 120s on weacon-cli).
    const timeoutMs = body.type === 'update-agent' ? 130_000 : body.type === 'plugin-status' ? 70_000 : undefined;
    const result = await dispatchAction(params.id, { type: body.type, payload: actionPayload }, { timeoutMs });

    // Synchronous actions do not self-report callbacks, so the platform records
    // their outcome after dispatch.
    // the platform records its outcome into the trace + derives a notification.
    // Extract the agent's inner result body: { ok, result:{updated,from,to}, error }.
    if (
      result.status !== 202
      && (body.type === 'update-agent'
        || body.type === 'repo-delete'
        || body.type === 'repo-link'
        || body.type === 'repo-unlink'
        || body.type === 'port-kill')
    ) {
      const agentBody = (result.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
      const ok = result.ok && agentBody.ok === true;
      const inner = (agentBody.result ?? {}) as Record<string, unknown>;
      await recordActionOutcome({
        agentId: params.id,
        actionId: result.actionId,
        actionType: body.type,
        ok,
        payload: ok
          ? body.type === 'update-agent'
            ? { updated: inner.updated, from: inner.from, to: inner.to, targetVersion: inner.targetVersion }
            : body.type === 'repo-delete' || body.type === 'repo-link' || body.type === 'repo-unlink'
              ? { name: inner.name }
              : { pid: inner.pid, port: inner.port, signal: inner.signal }
          : body.type === 'port-kill'
            ? body.payload
            : undefined,
        error: agentBody.error ?? (result.ok ? undefined : `dispatch failed (status ${result.status})`),
      });
    }

    return NextResponse.json(
      { ok: result.ok, agentId: params.id, actionId: result.actionId, status: result.status, body: result.body },
      { status: result.ok && pluginMutation && (result.body as { result?: { accepted?: boolean } } | null)?.result?.accepted ? 202 : result.status },
    );
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
