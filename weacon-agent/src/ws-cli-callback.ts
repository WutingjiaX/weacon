import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { configureWsCallbackTransport, type CallbackBody } from './callback.js';
import { readLocalControl } from './local-control.js';
import { weaconHome, getAgentId } from './identity.js';
import { getVersion } from './version.js';
import { resolveTaskContext } from './task-context.js';

/** Only a WS resident selects this path; conventional CLI callbacks are unchanged. */
export function configureWsCliCallbacks(weaconUrl: string): void {
  // A stopped WS resident must still have somewhere to resume queued CLI
  // notifications. This fallback selects its outbox only; it grants no access.
  let local = readLocalControl();
  if (!local) {
    try { local = JSON.parse(fs.readFileSync(path.join(weaconHome(), 'agent-local-control.json'), 'utf8')); }
    catch { return; }
  }
  if (local?.transport !== 'reverse-ws' || typeof local.weaconUrl !== 'string'
    || local.weaconUrl.replace(/\/+$/, '') !== weaconUrl.replace(/\/+$/, '') || typeof local.url !== 'string') return;
  let parsed: URL;
  try { parsed = new URL(local.url); } catch { return; }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/'
    || parsed.username || parsed.password || parsed.search || parsed.hash || typeof local.token !== 'string') return;
  const inTask = process.env.WEACON_TASK_CONTEXT_TOKEN !== undefined;
  const token = inTask ? process.env.WEACON_TASK_CONTEXT_TOKEN : local.token;
  configureWsCallbackTransport(async (body) => {
    const response = await fetch(`${local.url}/internal/ws-callback`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
      headers: { authorization: `Bearer ${token ?? ''}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json() as { delivered?: boolean };
    return response.ok && result.delivered === true;
  });
}

export async function handleWsCliCallback(req: IncomingMessage, res: ServerResponse, raw: string,
  sender: (body: CallbackBody) => Promise<boolean>): Promise<void> {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
  };
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
  const local = readLocalControl();
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
    || !token || (!resolveTaskContext(token) && (!local || local.pid !== process.pid || token !== local.token))) {
    json(401, { ok: false, error: 'invalid local callback context' }); return;
  }
  let body: CallbackBody;
  try { body = JSON.parse(raw) as CallbackBody; }
  catch { json(400, { ok: false, error: 'invalid callback JSON' }); return; }
  if (!body || body.agentId !== getAgentId() || body.actionType !== 'agent-notify'
    || body.type !== 'notify' || body.notify !== true || body.actionId !== undefined
    || !/^[a-f0-9-]{36}$/i.test(body.eventId ?? '')) {
    json(400, { ok: false, error: 'invalid CLI notification callback' }); return;
  }
  json(200, { ok: true, delivered: await sender({ ...body, version: getVersion() }) });
}
