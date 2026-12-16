import { pluginMutationActive } from './plugin.js';
import type { ActionResult } from './index.js';
import { AGENT_INSTANCE_ID } from '../runtime-instance.js';

/** Agent only forwards lifecycle operations to its supervising CLI. */
export async function agentControl(type: string, payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  try {
    switch (type) {
      case 'update-agent': {
        // Ask our supervising weacon-cli to update this machine's weacon-agent
        // to the Platform-controlled stable version (same logic as the nightly
        // check). We can't install/restart ourselves — the supervisor owns that
        // and would fight our respawn. The cli exposes a loopback control server
        // whose URL it injects as WEACON_CLI_CONTROL_URL when it spawns us.
        const controlUrl = process.env.WEACON_CLI_CONTROL_URL;
        if (!controlUrl) {
          return { ok: false, type, error: 'update-agent: not supervised by weacon-cli (no control url)' };
        }
        if (payload.operation === 'status') {
          const updateActionId = typeof payload.updateActionId === 'string' ? payload.updateActionId : '';
          if (!/^[a-zA-Z0-9-]{1,64}$/.test(updateActionId)) return { ok: false, type, error: 'update-agent: invalid updateActionId' };
          const response = await fetch(`${controlUrl.replace(/\/$/, '')}/update-status`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ actionId: updateActionId }), signal: AbortSignal.timeout(3_000),
          });
          const body = await response.json().catch(() => null) as { ok?: boolean; receipt?: unknown } | null;
          return response.ok && body?.ok ? { ok: true, type, result: { receipt: body.receipt } }
            : { ok: false, type, error: 'update-agent: update receipt unavailable' };
        }
        if (pluginMutationActive()) return { ok: false, type, error: 'Plugin 操作正在执行，请稍后重试更新' };
        const weaconUrl = String(payload.weaconUrl ?? '').trim();
        const auth = String(payload.auth ?? '').trim();
        const targetVersion = String(payload.targetVersion ?? '').trim();
        if (!/^https?:\/\//i.test(weaconUrl)) {
          return { ok: false, type, error: 'update-agent: missing or invalid payload.weaconUrl' };
        }
        if (!auth) {
          return { ok: false, type, error: 'update-agent: missing payload.auth' };
        }
        if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(targetVersion)) {
          return { ok: false, type, error: 'update-agent: missing or invalid payload.targetVersion' };
        }
        const res = await fetch(`${controlUrl.replace(/\/$/, '')}/update`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ weaconUrl, auth, targetVersion, sourceInstanceId: AGENT_INSTANCE_ID,
            ...(actionId && /^[a-zA-Z0-9-]{1,64}$/.test(actionId) ? { actionId } : {}) }),
          signal: AbortSignal.timeout(210_000),
        });
        const body = (await res.json().catch(() => null)) as
          | {
              ok?: boolean;
              updated?: boolean;
              from?: string | null;
              to?: string | null;
              targetVersion?: string | null;
              restartRequired?: boolean;
              sourceInstanceId?: string;
              codexVersion?: string;
              codexNotInstalled?: boolean;
              error?: string;
            }
          | null;
        if (!res.ok || !body?.ok) {
          return { ok: false, type, error: body?.error ?? `weacon-cli /update failed (status ${res.status})` };
        }
        // If updated, weacon-cli will gracefully restart us right after this
        // response is sent back to the platform.
        return {
          ok: true,
          type,
          result: {
            updated: body.updated, from: body.from, to: body.to, targetVersion: body.targetVersion ?? body.to,
            ...(typeof body.restartRequired === 'boolean' ? { restartRequired: body.restartRequired } : {}),
            ...(typeof body.sourceInstanceId === 'string' ? { sourceInstanceId: body.sourceInstanceId } : {}),
            ...(typeof body.codexVersion === 'string' ? { codexVersion: body.codexVersion } : {}),
            ...(body.codexNotInstalled === true ? { codexNotInstalled: true } : {}),
          },
        };
      }

      case 'shutdown': {
        // Stop this machine's entire weacon supervision stack (weacon-agent +
        // weacon-cli). Used by the platform right before it deletes a DevBox:
        // killing the stack stops the 5s reports, so the deleted row isn't
        // re-created by the next report. Like `update-agent`, we can't do this
        // ourselves — the supervisor owns the process tree and would fight us —
        // so we ask the supervising weacon-cli via its loopback control server
        // (WEACON_CLI_CONTROL_URL, injected by the supervisor when it spawns us).
        const controlUrl = process.env.WEACON_CLI_CONTROL_URL;
        if (!controlUrl) {
          return { ok: false, type, error: 'shutdown: not supervised by weacon-cli (no control url)' };
        }
        const res = await fetch(`${controlUrl.replace(/\/$/, '')}/shutdown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(10_000),
        });
        const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
        if (!res.ok || !body?.ok) {
          return { ok: false, type, error: body?.error ?? `weacon-cli /shutdown failed (status ${res.status})` };
        }
        // weacon-cli will stop the whole stack right after this response flushes
        // back to the platform — including killing this agent process.
        return { ok: true, type, result: { stopping: true } };
      }

      case 'restart-agent': {
        const controlUrl = process.env.WEACON_CLI_CONTROL_URL;
        if (!controlUrl) return { ok: false, type, error: 'Restart 需要 weacon-cli 托管，请升级 CLI 并手动 stop/start 一次' };
        const probe = payload.operation === 'probe';
        const status = payload.operation === 'status';
        const endpoint = probe ? 'health' : status ? 'restart-status' : payload.updateCodex === true ? 'restart-with-codex-update' : 'restart';
        const requestedId = status ? String(payload.restartActionId ?? '') : actionId;
        if (!probe && !requestedId) return { ok: false, type, error: 'restart-agent: missing actionId' };
        const res = await fetch(`${controlUrl.replace(/\/$/, '')}/${endpoint}`, {
          method: probe ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json' },
          ...(probe ? {} : { body: JSON.stringify({ actionId: requestedId, ...(status ? { agentPid: process.pid } : {}) }) }),
          signal: AbortSignal.timeout(8_000),
        });
        const body = await res.json().catch(() => null) as { ok?: boolean; restarting?: boolean; capabilities?: string[]; error?: string; receipt?: unknown } | null;
        if (probe) return { ok: true, type, result: {
          supported: res.ok && ['restart-stack', 'restart-status'].every((capability) => body?.capabilities?.includes(capability)),
          updateCodexSupported: res.ok && body?.capabilities?.includes('restart-update-codex') === true,
        } };
        if (!res.ok || !body?.ok) return { ok: false, type, error: body?.error ?? 'CLI 不支持 Restart，请升级 weacon-cli 并手动 stop/start 一次' };
        if (status) return { ok: true, type, result: { receipt: body.receipt } };
        return { ok: true, type, result: { restarting: body.restarting, actionId } };
      }
      default: return { ok: false, type, error: 'unsupported lifecycle action' };
    }
  } catch (error) {
    return { ok: false, type, ...(['restart-agent', 'update-agent'].includes(type) ? { result: { outcomeUnknown: true } } : {}), error: error instanceof Error ? error.message : String(error) };
  }
}
