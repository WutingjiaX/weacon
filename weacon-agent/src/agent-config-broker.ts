import type { IncomingMessage, ServerResponse } from 'node:http';
import { getAgentId } from './identity.js';
import { readLocalControl } from './local-control.js';
import { resolveTaskContext } from './task-context.js';

const FIELDS = new Set(['operation', 'scope', 'teamId', 'id', 'name', 'description', 'defaultProvider', 'agentsMd', 'skills', 'files', 'expectedVersion',
  'requestId', 'sourceId', 'sourceVersion', 'shareToken', 'mode', 'botId', 'expectedConfigVersion']);

const WORKSPACE_FIELDS = new Set(['operation', 'teamId', 'requirementId', 'requestId', 'devboxId', 'name',
  'description', 'associationValues', 'meegoUrl', 'requirementName', 'requirementDescription', 'featureId', 'repos']);

export function handleAgentConfigBroker(req: IncomingMessage, res: ServerResponse, readBody: () => Promise<string>) {
  return handleBoundBroker(req, res, readBody, 'agent-configs');
}

export function handleWorkspaceBroker(req: IncomingMessage, res: ServerResponse, readBody: () => Promise<string>) {
  return handleBoundBroker(req, res, readBody, 'workspace');
}

async function handleBoundBroker(req: IncomingMessage, res: ServerResponse, readBody: () => Promise<string>,
  target: 'agent-configs' | 'workspace'): Promise<void> {
  const fields = target === 'workspace' ? WORKSPACE_FIELDS : FIELDS;
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
    send(401, { ok: false, code: 'INVALID_CONTEXT', error: '仅允许本机调用' }); return;
  }
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
  const context = resolveTaskContext(token);
  const local = context ? null : readLocalControl();
  if (!context && (!local || local.pid !== process.pid || token !== local.token)) {
    send(401, { ok: false, code: 'INVALID_CONTEXT', error: 'Task 或本机控制凭证已失效' }); return;
  }
  let input: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(await readBody());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    input = value as Record<string, unknown>;
    if (Object.keys(input).some((key) => !fields.has(key))) throw new Error();
  } catch (error) {
    if ((error as { code?: string })?.code === 'PAYLOAD_TOO_LARGE') send(413, { ok: false, code: 'PAYLOAD_TOO_LARGE', error: target === 'workspace' ? '请求不能超过 256 KiB' : '请求不能超过 400 MiB' });
    else send(400, { ok: false, code: 'INVALID_REQUEST', error: '请求格式无效或包含未知字段' });
    return;
  }
  const weaconUrl = process.env.WEACON_URL, auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) { send(503, { ok: false, code: 'PLATFORM_UNAVAILABLE', error: 'Agent 未连接 Weacon Platform' }); return; }
  try {
    const response = await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/${target}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(target === 'workspace' ? 60_000 : 35_000),
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...input, agentId: getAgentId(), sourceContext: context
        ? { kind: 'task', taskId: context.taskId, chatId: context.chatId, provider: context.provider }
        : { kind: 'local' } }),
    });
    const body = await response.json() as Record<string, unknown>;
    if (target === 'workspace') {
      for (const key of ['taskUrl', 'requirementUrl']) {
        const path = body[key];
        if (typeof path === 'string' && /^\/(tasks|requirements)\?/.test(path)) body[key] = weaconUrl.replace(/\/+$/, '') + path;
      }
    }
    send(response.status, body);
  } catch { send(502, { ok: false, code: 'PLATFORM_UNAVAILABLE', ...(target === 'workspace' && { status: 'unknown' }), error: '平台暂不可用，请用原请求重试' }); }
}
