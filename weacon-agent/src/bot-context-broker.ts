import type { IncomingMessage, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { getAgentId } from './identity.js';
import { botContextRuntime } from './bot-context-runtime.js';
import type { TaskContext } from './task-context.js';

const FIELDS = new Set(['operation', 'query', 'since', 'until', 'groupId', 'requirementId', 'limit', 'order', 'cursor', 'chatId', 'exportId',
  'patterns', 'match', 'role', 'ignoreCase', 'searchId', 'sessionId', 'provider', 'snapshotId']);

export async function handleBotContextBroker(req: IncomingMessage, res: ServerResponse, input: unknown, context: TaskContext): Promise<void> {
  const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const scope = botContextRuntime(context);
  if (!scope || context.botContextTurnId !== scope.turnId) {
    json(403, { ok: false, error: 'Bot 历史召回授权已失效或不属于当前轮次，请使用本轮上下文' }); return;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) { json(400, { ok: false, error: 'invalid bot-context request' }); return; }
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some((field) => !FIELDS.has(field))) { json(400, { ok: false, error: 'unknown bot-context field' }); return; }
  if (body.operation === 'scope') {
    json(200, { ok: true, taskId: scope.taskId, chatId: scope.chatId, workspace: scope.workspace, turnId: scope.turnId }); return;
  }
  if (!['list', 'export-init', 'export-status', 'export-file', 'export-cleanup', 'grep-init', 'grep-status', 'grep-results', 'grep-cleanup'].includes(String(body.operation))) {
    json(400, { ok: false, error: 'invalid bot-context operation' }); return;
  }
  const weaconUrl = process.env.WEACON_URL, auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) { json(503, { ok: false, error: 'Agent 未连接 Weacon Platform' }); return; }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), 35_000); timer.unref(); };
  const close = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close', close);
  try {
    touch();
    const response = await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/bot-context`, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json',
        ...(req.headers.range ? { range: req.headers.range } : {}), ...(req.headers['if-range'] ? { 'if-range': String(req.headers['if-range']) } : {}) },
      body: JSON.stringify({ ...body, agentId: getAgentId(), sourceContext: {
        taskId: scope.taskId, chatId: scope.chatId, provider: scope.provider, turnId: scope.turnId,
      } }),
    });
    if (botContextRuntime(context) !== scope) throw new Error('Bot context changed during recall');
    const headers: Record<string, string> = { 'cache-control': 'no-store' };
    for (const name of ['content-type', 'content-range', 'content-length', 'etag', 'accept-ranges', 'x-weacon-session-sha256', 'x-weacon-session-bytes']) {
      const value = response.headers.get(name); if (value) headers[name] = value;
    }
    res.writeHead(response.status, headers);
    if (response.body) {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        if (botContextRuntime(context) !== scope) throw new Error('Bot context changed during recall');
        touch();
        if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
      }
    }
    res.end();
  } catch {
    if (res.headersSent) res.destroy();
    else json(502, { ok: false, error: 'Bot context 暂不可用或当前轮次已变化，请重试查询' });
  } finally { clearTimeout(timer); controller.abort(); res.removeListener('close', close); }
}
