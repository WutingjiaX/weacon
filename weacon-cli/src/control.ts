import http from 'node:http';
import type { AgentUpdater } from './updater.js';
import type { Supervisor } from './supervisor.js';
import { restartStatus } from './restart.js';
import { readUpdateReceipt, UPDATE_ACTION_ID, writeUpdateReceipt, type UpdateOutcome } from './update-receipt.js';

export const DEFAULT_CONTROL_PORT = 51777;

export interface ControlHandle {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': buf.length });
  res.end(buf);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 64 * 1024) throw new Error('request body too large');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid JSON body');
  return parsed as Record<string, unknown>;
}

/**
 * Loopback-only control server owned by the resident weacon-cli supervisor.
 * It is how the weacon-agent CHILD asks its cli PARENT to run an update on
 * behalf of the platform (the platform can only reach the agent's /action).
 *
 * Bound to 127.0.0.1 so nothing off-box can trigger an update. The agent finds
 * this via the WEACON_CLI_CONTROL_URL env the supervisor injects when spawning.
 *
 *   GET  /health   → { ok, role:'weacon-cli', pid }
 *   POST /update   → run the explicit Agent updater; respond
 *                    FIRST with { ok, updated, from, to }, then (if updated)
 *                    gracefully restart the agent — the restart kills the agent
 *                    process handling the platform request, so it must happen
 *                    after this response has flushed to it.
 *   POST /shutdown → stop the entire supervision stack (agent + this cli).
 *                    Respond FIRST, then SIGTERM ourselves so the daemon's
 *                    graceful shutdown handler runs (stops the agent, closes
 *                    this server, exits, clears the pidfile). Deferred past the
 *                    response for the same reason as /update: the shutdown kills
 *                    the agent process handling the platform request.
 */
export function startControlServer(
  updater: AgentUpdater,
  supervisor: Supervisor,
  preferredPort: number,
  restart?: (actionId: string, updateCodex: boolean) => Promise<{
    commit: () => void | Promise<void>; cancel: () => void; duplicate?: boolean;
    finished?: Promise<{ ok: boolean; error?: string }>;
  }>,
): Promise<ControlHandle> {
  if (!Number.isInteger(preferredPort) || preferredPort < 0 || preferredPort > 65535) {
    return Promise.reject(new Error(`invalid control port: ${preferredPort}`));
  }
  let busy = false;
  let restartActionId: string | undefined;
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    try {
      if (req.method === 'GET' && (url === '/health' || url === '/')) {
        sendJson(res, 200, { ok: true, role: 'weacon-cli', pid: process.pid, capabilities: restart ? ['restart-stack', 'restart-status', 'restart-update-codex'] : [] });
        return;
      }
      if (req.method === 'POST' && url === '/restart-status') {
        const body = await readJsonBody(req);
        const actionId = typeof body.actionId === 'string' ? body.actionId : '';
        if (!/^[a-zA-Z0-9-]{1,64}$/.test(actionId)) {
          sendJson(res, 400, { ok: false, error: 'invalid restart actionId' }); return;
        }
        sendJson(res, 200, { ok: true, receipt: restartStatus(actionId, supervisor.restartSnapshot().agentPid, body.agentPid) });
        return;
      }
      if (req.method === 'POST' && (url === '/restart' || url === '/restart-with-codex-update')) {
        const body = await readJsonBody(req);
        const actionId = typeof body.actionId === 'string' ? body.actionId : '';
        if (!/^[a-zA-Z0-9-]{1,64}$/.test(actionId)) {
          sendJson(res, 400, { ok: false, error: 'invalid restart actionId' });
          return;
        }
        if (restartActionId === actionId) {
          sendJson(res, 200, { ok: true, restarting: true, actionId });
          return;
        }
        if (!restart) {
          sendJson(res, 409, { ok: false, error: 'CLI restart is unavailable; upgrade weacon-cli and stop/start it once' });
          return;
        }
        if (busy) {
          sendJson(res, 409, { ok: false, error: 'another lifecycle operation is running' });
          return;
        }
        busy = true;
        let handoff: Awaited<ReturnType<NonNullable<typeof restart>>>;
        try { handoff = await restart(actionId, url === '/restart-with-codex-update'); }
        catch (error) { busy = false; throw error; }
        if (handoff.duplicate) busy = false;
        restartActionId = actionId;
        // Keep the watchdog alive until the worker actually shuts this CLI
        // down. A worker dying before that must release lifecycle operations.
        void handoff.finished?.then((result) => {
          if (restartActionId !== actionId) return;
          busy = false;
          if (!result.ok) console.error('[weacon-cli] restart failed:', result.error);
        });
        let committed = false;
        res.once('finish', () => {
          committed = true;
          void Promise.resolve().then(() => handoff.commit()).catch((error: unknown) => {
            handoff.cancel();
            if (restartActionId === actionId) { busy = false; restartActionId = undefined; }
            console.error('[weacon-cli] restart handoff failed:', error instanceof Error ? error.message : String(error));
          });
        });
        res.once('close', () => {
          if (!committed) { handoff.cancel(); busy = false; restartActionId = undefined; }
        });
        sendJson(res, 200, { ok: true, restarting: true, actionId });
        return;
      }
      if (req.method === 'POST' && url === '/update-status') {
        const { actionId } = await readJsonBody(req);
        if (typeof actionId !== 'string' || !UPDATE_ACTION_ID.test(actionId)) {
          sendJson(res, 400, { ok: false, error: 'invalid update actionId' });
          return;
        }
        sendJson(res, 200, { ok: true, receipt: readUpdateReceipt(actionId) });
        return;
      }
      if (req.method === 'POST' && url === '/update') {
        const body = await readJsonBody(req);
        const weaconUrl = typeof body.weaconUrl === 'string' ? body.weaconUrl : '';
        const auth = typeof body.auth === 'string' ? body.auth : '';
        const requestedTarget = typeof body.targetVersion === 'string' ? body.targetVersion : '';
        if (!weaconUrl || !auth || !requestedTarget) {
          sendJson(res, 400, { ok: false, error: 'missing weaconUrl/auth/targetVersion' });
          return;
        }
        const actionId = body.actionId;
        if (actionId !== undefined && (typeof actionId !== 'string' || !UPDATE_ACTION_ID.test(actionId))) {
          sendJson(res, 400, { ok: false, error: 'invalid update actionId' });
          return;
        }
        const targetVersion = requestedTarget.trim();
        const saved = actionId ? readUpdateReceipt(actionId) : null;
        if (saved) {
          if (saved.targetVersion !== targetVersion) {
            sendJson(res, 409, { ok: false, error: 'update action target version changed' });
            return;
          }
          sendJson(res, saved.outcome.ok ? 200 : 500, saved.outcome);
          return;
        }
        if (busy) { sendJson(res, 409, { ok: false, error: 'another lifecycle operation is running' }); return; }
        busy = true;
        const sourceInstanceId = typeof body.sourceInstanceId === 'string' && UPDATE_ACTION_ID.test(body.sourceInstanceId)
          ? body.sourceInstanceId : undefined;
        let outcome: UpdateOutcome;
        try {
          // Install-first / respond / then-restart: do not kill the caller.
          const result = await updater.checkAndUpdate(targetVersion, { restart: false });
          const connectionChanged = supervisor.updateAgentConnection(weaconUrl, auth);
          outcome = {
            ok: true, ...result, targetVersion: result.to, connectionChanged, sourceInstanceId,
            restartRequired: result.updated || connectionChanged || 'codexVersion' in result,
          };
        } catch (error) {
          outcome = { ok: false, error: (error instanceof Error ? error.message : String(error)).replaceAll(auth, '[redacted]') };
        }
        try {
          if (actionId) writeUpdateReceipt({ actionId, targetVersion, outcome });
        } catch (error) { busy = false; throw error; }
        sendJson(res, outcome.ok ? 200 : 500, outcome);
        if (outcome.ok && outcome.restartRequired) {
          // Defer past this response so the agent gets its answer before we
          // kill and respawn it.
          setTimeout(() => {
            void supervisor.restart().catch((error: unknown) => {
              console.error('[weacon-cli] update restart failed:', error instanceof Error ? error.message : String(error));
            }).finally(() => { busy = false; });
          }, 250);
        } else busy = false;
        return;
      }
      if (req.method === 'POST' && url === '/shutdown') {
        if (busy) { sendJson(res, 409, { ok: false, error: 'another lifecycle operation is running' }); return; }
        busy = true;
        // Stop the whole stack. Answer the agent first, then SIGTERM ourselves
        // — the daemon's shutdown handler (cli.ts) stops the agent, closes this
        // server, and exits (the singleton exit hook clears the pidfile). Defer
        // past this response, like /update, so the agent gets its answer before
        // its own process is killed.
        sendJson(res, 200, { ok: true, stopping: true });
        setTimeout(() => {
          try { process.kill(process.pid, 'SIGTERM'); } catch { /* noop */ }
        }, 250);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return new Promise((resolve, reject) => {
    const listen = (candidate: number, allowFallback: boolean) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        if (allowFallback && err.code === 'EADDRINUSE') {
          console.warn(`[weacon-cli] preferred control port ${preferredPort} is in use; selecting an available port`);
          listen(0, false);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('could not resolve bound control port'));
          return;
        }
        const port = address.port;
        console.log(`[weacon-cli] control server on 127.0.0.1:${port} (POST /update, /restart, /shutdown)`);
        resolve({
          server,
          port,
          close: () => new Promise<void>((r) => server.close(() => r())),
        });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, '127.0.0.1');
    };

    listen(preferredPort, preferredPort !== 0);
  });
}
