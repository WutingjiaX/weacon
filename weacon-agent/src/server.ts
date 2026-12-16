import { MAX_AGENT_CONFIG_BODY_BYTES } from './agent-config-limits.js';
import http from 'node:http';
import { handleLocalChatsBroker } from './local-chats/broker.js';
import type { HeartbeatHealth } from './heartbeat.js';
import { runAction, type ActionRequest } from './actions/index.js';
import { getAgentId } from './identity.js';
import { getVersion } from './version.js';
import { logRequest, logResponse } from './logger.js';
import { installTerminalWebSocket } from './terminal.js';
import { ChatStatusRequestError, updateChatStatusForContext, validateChatStatusInput } from './chat-status.js';
import { isTaskContextProvider, resolveTaskContext, type TaskContext } from './task-context.js';
import { handleBotContextBroker } from './bot-context-broker.js';
import { handleAgentConfigBroker, handleWorkspaceBroker } from './agent-config-broker.js';
import {
  createScheduledTaskForContext,
  deleteScheduledTaskForContext,
  listScheduledTasksForOwner,
  setScheduledTaskEnabledForContext,
  updateScheduledTaskForContext,
  validateScheduledTaskInput,
  validateScheduledTaskUpdateInput,
  triggerScheduledTaskForContext,
  validateScheduledTaskTriggerInput,
  ScheduledTaskRequestError,
} from './scheduled-tasks.js';
import { requestBotSetting, type BotSettingRequest } from './bot-setting.js';
import { inspectTargetNotify, sendTargetNotify } from './target-notify-outbox.js';
import { TargetNotifyError } from './notify-target.js';
import { readLocalControl } from './local-control.js';
import { ChatOperationError, requestChatOperation, validateChatOperationInput } from './chat-operations.js';
import { isChatCreationRequest, requestChatCreation, validateChatCreationInput } from './chat-creation.js';
import { requestChatDirectory, requestChatPluginOperation } from './chat-directory.js';
import { CHAT_TURN_TOKEN_HEADER, resolveChatCreationContext, type ChatTurnScope } from './chat-creation-context.js';
import { startUserSessionReferenceCleanup } from './actions/user-session-references.js';
import { startSessionDownloadCleanup } from './actions/session-download-export.js';
import { startAntigravityReferenceCleanup } from './actions/chat-session-transfer.js';

export interface ServerHandle {
  server: http.Server;
  /** The port actually bound. May differ from the preferred port after fallback. */
  port: number;
  close: () => Promise<void>;
}

export interface StartServerOptions {
  /** Fail on EADDRINUSE instead of asking the kernel for an available port. */
  strictPort?: boolean;
  host?: string;
  auth?: string;
  heartbeat?: () => HeartbeatHealth | undefined;
  wsCallback?: (body: import('./callback.js').CallbackBody) => Promise<boolean>;
}

// General actions retain their existing bound. Configuration control characters
// can expand sixfold (60 MiB of text becomes 360 MiB of JSON).
const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': buf.length });
  res.end(buf);
}

function readBody(req: http.IncomingMessage, limit = MAX_REQUEST_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, failed = false;
    req.on('data', (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        failed = true;
        reject(Object.assign(new Error('request body too large'), { code: 'PAYLOAD_TOO_LARGE' }));
        if (limit === MAX_REQUEST_BODY_BYTES) req.destroy();
        else req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      try { resolve(limit === MAX_AGENT_CONFIG_BODY_BYTES
        ? new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) : Buffer.concat(chunks).toString('utf8')); }
      catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

function resolveTaskSourceTurn(context: TaskContext | null, token: string | string[] | undefined, scope: ChatTurnScope = 'owner') {
  if (!context?.chatId || typeof token !== 'string') return;
  const turn = resolveChatCreationContext(token, scope);
  if (turn?.chatId === context.chatId && turn.taskId === context.taskId && turn.provider === context.provider) return turn;
}

/**
 * The weacon-agent HTTP service. Exposes:
 *   GET  /health  → { ok, agentId, version }
 *   POST /action  → run a { type, payload } action, return its result
 *
 * The Weacon platform reaches this at http://<reported-ip>:<port>.
 *
 * A bound agent requires its credential from the first request.
 */
export function startServer(port: number, opts: StartServerOptions = {}): Promise<ServerHandle> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return Promise.reject(new Error(`invalid listen port: ${port}`));
  }
  startSessionDownloadCleanup();
  startAntigravityReferenceCleanup();
  startUserSessionReferenceCleanup();
  // Never accept an action before binding, including loopback and startup.
  const binding = opts.auth?.trim();
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    try {
      if (req.method === 'GET' && (url === '/health' || url === '/healthz' || url === '/')) {
        sendJson(res, 200, { ok: true, agentId: getAgentId(), version: getVersion(),
          agentPid: process.pid, heartbeat: opts.heartbeat?.() });
        return;
      }
      if (req.method === 'POST' && url === '/action') {
        if (!binding || req.headers.authorization !== `Bearer ${binding}`) {
          sendJson(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }
        const raw = await readBody(req, MAX_AGENT_CONFIG_BODY_BYTES);
        let parsed: ActionRequest;
        try {
          parsed = raw ? (JSON.parse(raw) as ActionRequest) : ({} as ActionRequest);
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        if (!parsed || typeof parsed.type !== 'string') {
          sendJson(res, 400, { ok: false, error: 'missing action "type"' });
          return;
        }
        const hasAgentRuntime = ['task-chat-send', 'task-chat-send-codex', 'task-chat-send-traex', 'task-chat-send-pi', 'task-chat-send-dsh', 'task-chat-send-antigravity'].includes(parsed.type)
          && parsed.payload && typeof parsed.payload === 'object' && 'taskAgentRuntime' in parsed.payload;
        if (Buffer.byteLength(raw) > MAX_REQUEST_BODY_BYTES && !hasAgentRuntime) {
          sendJson(res, 413, { ok: false, error: 'request body too large' });
          return;
        }
        // Persist the input, run, then persist the output + duration to the
        // local daily action log (~/.weacon/agent-log/<date>/actions.log).
        const auditRequest = parsed.type !== 'action-history';
        if (auditRequest) logRequest(parsed);
        const start = Date.now();
        const result = await runAction(parsed);
        if (auditRequest) logResponse(parsed, result, Date.now() - start);
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }
      if (url.startsWith('/internal/local-chats/')) {
        await handleLocalChatsBroker(req, res, () => readBody(req));
        return;
      }
      if (opts.wsCallback && req.method === 'POST' && url === '/internal/ws-callback') {
        const { handleWsCliCallback } = await import('./ws-cli-callback.js');
        await handleWsCliCallback(req, res, await readBody(req), opts.wsCallback);
        return;
      }
      if (req.method === 'POST' && url === '/internal/workspace') {
        await handleWorkspaceBroker(req, res, () => readBody(req, 256 * 1024));
        return;
      }
      if (req.method === 'POST' && url === '/internal/agent-configs') {
        await handleAgentConfigBroker(req, res, () => readBody(req, MAX_AGENT_CONFIG_BODY_BYTES));
        return;
      }
      if (req.method === 'POST' && url === '/internal/bot-context') {
        const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
        const context = resolveTaskContext(token);
        if (!context?.chatId || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
          sendJson(res, 401, { ok: false, error: 'invalid Chat context' }); return;
        }
        let input: unknown;
        try { input = JSON.parse(await readBody(req)); }
        catch { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return; }
        await handleBotContextBroker(req, res, input, context);
        return;
      }
      if (req.method === 'POST' && url === '/internal/orchestrator') {
        const address = req.socket.remoteAddress ?? '';
        const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
        const turnToken = req.headers[CHAT_TURN_TOKEN_HEADER];
        const turn = resolveTaskSourceTurn(resolveTaskContext(token), turnToken, 'orchestrator');
        const localControl = turnToken === undefined ? readLocalControl() : null;
        const host = localControl?.pid === process.pid && token === localControl.token;
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) || (!turn && !host)) {
          sendJson(res, 403, { ok: false, error: 'Orchestrator requires an authorized hosted Chat turn or local control token' });
          return;
        }
        const { forwardOrchestrator } = await import('./orchestrator-broker.js');
        let body: unknown;
        try { body = JSON.parse(await readBody(req, 7 * 1024 * 1024)); }
        catch { sendJson(res, 400, { ok: false, error: 'invalid Orchestrator JSON body' }); return; }
        try {
          const result = await forwardOrchestrator(body, turn ?? 'host');
          sendJson(res, result.statusCode, result.body);
        } catch (error) {
          const status = error instanceof ChatOperationError ? error.statusCode : 502;
          sendJson(res, status, { ok: false, error: error instanceof ChatOperationError ? error.message : 'Orchestrator Platform request unavailable' });
        }
        return;
      }
      if (req.method === 'POST' && url === '/internal/chat-operations') {
        const address = req.socket.remoteAddress;
        const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
        const context = resolveTaskContext(token);
        const creationContext = resolveChatCreationContext(token);
        const localControl = readLocalControl();
        const host = localControl?.pid === process.pid && token === localControl.token;
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address ?? '')
          || (!context && !creationContext && !host)) {
          sendJson(res, 401, { ok: false, error: 'invalid task context or local control token' });
          return;
        }
        let body: unknown;
        try { body = JSON.parse(await readBody(req)); }
        catch { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return; }
        if (body && typeof body === 'object' && 'operation' in body && body.operation === 'directory') {
          if (!host) throw new ChatOperationError(403, 'Weacon directory requires a local control token');
          if (!('selector' in body) || Object.keys(body).length !== 2) throw new ChatOperationError(400, 'invalid Weacon directory request');
          const result = await requestChatDirectory(body.selector);
          sendJson(res, result.statusCode, result.body);
          return;
        }
        if (body && typeof body === 'object' && 'operation' in body && body.operation === 'agent-task-dispatch') {
          if (!host) throw new ChatOperationError(403, 'Agent dispatch requires a local control token');
          const result = await requestChatPluginOperation(body as Record<string, unknown>);
          sendJson(res, result.statusCode, result.body);
          return;
        }
        const turnToken = req.headers[CHAT_TURN_TOKEN_HEADER];
        if (isChatCreationRequest(body)) {
          if (!host && !context?.chatId && !creationContext) {
            throw new ChatOperationError(403, 'Chat creation requires a Task Chat context or local control token');
          }
          const input = validateChatCreationInput(body);
          const sourceContext = context?.chatId ? { taskId: context.taskId, chatId: context.chatId, provider: context.provider } : undefined;
          const sourceTurn = sourceContext
            ? input.operation === 'create' && resolveTaskSourceTurn(context, turnToken, 'creation')
            : creationContext;
          const source = sourceTurn ? { sourceTurn } : sourceContext ? { sourceContext } : undefined;
          const result = await requestChatCreation(input, source);
          sendJson(res, result.statusCode, result.body);
          return;
        }
        if (!host && !context) throw new ChatOperationError(403, 'Chat creation credentials are scoped to creation operations');
        const input = validateChatOperationInput(body);
        const sourceTurn = input.operation === 'read' ? undefined : resolveTaskSourceTurn(context, turnToken);
        const result = await requestChatOperation(input, context ?? undefined, sourceTurn);
        sendJson(res, result.statusCode, result.body);
        return;
      }
      if (req.method === 'PATCH' && url === '/internal/chat-status') {
        const authorization = req.headers.authorization ?? '';
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        const context = resolveTaskContext(token);
        if (!context) {
          sendJson(res, 401, { ok: false, error: 'invalid task context' });
          return;
        }
        let body: unknown;
        try { body = JSON.parse(await readBody(req)); }
        catch { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return; }
        const input = validateChatStatusInput(body);
        sendJson(res, 200, await updateChatStatusForContext(context, input));
        return;
      }
      if ((req.method === 'GET' || req.method === 'POST') && url === '/internal/scheduled-tasks') {
        const authorization = req.headers.authorization ?? '';
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        const context = resolveTaskContext(token);
        if (!context) {
          sendJson(res, 401, { ok: false, error: 'invalid task context' });
          return;
        }
        if (req.method === 'GET') {
          const schedules = await listScheduledTasksForOwner(context);
          sendJson(res, 200, { ok: true, schedules });
          return;
        }
        const raw = await readBody(req);
        const input = validateScheduledTaskInput(raw ? JSON.parse(raw) : {});
        const schedule = await createScheduledTaskForContext(context, input);
        sendJson(res, 200, { ok: true, schedule });
        return;
      }
      const scheduledTriggerMatch = /^\/internal\/scheduled-tasks\/([^/?]+)\/trigger$/.exec(url);
      if (req.method === 'POST' && scheduledTriggerMatch) {
        const authorization = req.headers.authorization ?? '';
        const context = resolveTaskContext(authorization.startsWith('Bearer ') ? authorization.slice(7) : '');
        if (!context) { sendJson(res, 401, { ok: false, error: 'invalid task context' }); return; }
        let body: unknown;
        try { body = JSON.parse(await readBody(req)); }
        catch { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return; }
        const input = validateScheduledTaskTriggerInput(body);
        const result = await triggerScheduledTaskForContext(context, decodeURIComponent(scheduledTriggerMatch[1]), input);
        sendJson(res, 202, result);
        return;
      }
      const scheduledTaskMatch = /^\/internal\/scheduled-tasks\/([^/?]+)$/.exec(url);
      if (scheduledTaskMatch && ['PUT', 'PATCH', 'DELETE'].includes(req.method ?? '')) {
        const authorization = req.headers.authorization ?? '';
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        const context = resolveTaskContext(token);
        if (!context) {
          sendJson(res, 401, { ok: false, error: 'invalid task context' });
          return;
        }
        const scheduleId = decodeURIComponent(scheduledTaskMatch[1]);
        const raw = req.method === 'DELETE' ? '' : await readBody(req);
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
        if (req.method === 'PUT') {
          const schedule = await updateScheduledTaskForContext(context, scheduleId, validateScheduledTaskUpdateInput(body));
          sendJson(res, 200, { ok: true, schedule });
        } else if (req.method === 'PATCH') {
          if (typeof body.enabled !== 'boolean') throw new Error('enabled must be a boolean');
          const schedule = await setScheduledTaskEnabledForContext(context, scheduleId, body.enabled);
          sendJson(res, 200, { ok: true, schedule });
        } else {
          await deleteScheduledTaskForContext(context, scheduleId);
          sendJson(res, 200, { ok: true });
        }
        return;
      }
      if (req.method === 'POST' && url === '/internal/notify') {
        const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        const context = resolveTaskContext(token);
        if (!context && token !== readLocalControl()?.token) {
          sendJson(res, 401, { ok: false, error: 'invalid task or local control context' }); return;
        }
        const raw = await readBody(req);
        if (Buffer.byteLength(raw) > 64 * 1024) { sendJson(res, 413, { ok: false, error: '通知请求过大' }); return; }
        let body: Record<string, unknown>;
        try { body = JSON.parse(raw); } catch { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) { sendJson(res, 400, { ok: false, error: 'invalid notify request' }); return; }
        try {
          if (body.operation !== 'send' && body.operation !== 'status') { sendJson(res, 400, { ok: false, error: 'invalid notify operation' }); return; }
          const result = body.operation === 'send' ? await sendTargetNotify(body.input) : await inspectTargetNotify(body.eventId);
          sendJson(res, result.statusCode, result.body);
        } catch (error) {
          if (!(error instanceof TargetNotifyError)) throw error;
          sendJson(res, error.status, { ok: false, code: error.code, error: error.message });
        }
        return;
      }
      if (req.method === 'POST' && url === '/internal/bot-setting') {
        const authorization = req.headers.authorization ?? '';
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        const localControl = readLocalControl();
        if (!resolveTaskContext(token) && token !== localControl?.token) {
          sendJson(res, 401, { ok: false, error: 'invalid task context' });
          return;
        }
        const weaconUrl = process.env.WEACON_URL;
        const auth = process.env.WEACON_AUTH;
        if (!weaconUrl || !auth) throw new Error('weacon-agent is not connected to Weacon Platform');
        const raw = await readBody(req);
        const body = (raw ? JSON.parse(raw) : {}) as BotSettingRequest;
        sendJson(res, 200, await requestBotSetting(weaconUrl, auth, body));
        return;
      }
      if (req.method === 'POST' && (url === '/internal/subagents' || url === '/internal/subagents/resume')) {
        const authorization = req.headers.authorization ?? '';
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        const context = resolveTaskContext(token);
        if (!context?.chatId || !context.subagentPermissions) {
          sendJson(res, 401, { ok: false, error: 'invalid chat context' });
          return;
        }
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        const label = typeof body.label === 'string' ? body.label.trim() : '';
        const resume = url.endsWith('/resume');
        if (!resume && body.provider !== undefined && !isTaskContextProvider(body.provider)) {
          sendJson(res, 400, { ok: false, error: 'invalid subagent provider' });
          return;
        }
        const subagentId = typeof body.subagentId === 'string' ? body.subagentId.trim() : '';
        const requestId = typeof body.requestId === 'string' ? body.requestId : '';
        if (resume && (!subagentId || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId))) {
          sendJson(res, 400, { ok: false, error: 'subagentId and UUID requestId are required' });
          return;
        }
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: 'prompt is required' });
          return;
        }
        const weaconUrl = process.env.WEACON_URL;
        const auth = process.env.WEACON_AUTH;
        if (!weaconUrl || !auth) throw new Error('weacon-agent is not connected to Weacon Platform');
        const sourceTurn = resume ? undefined : resolveTaskSourceTurn(context, context.subagentTurnToken);
        const response = await fetch(`${weaconUrl.replace(/\/$/, '')}/api/subagent/${resume ? 'resume' : 'dispatch'}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            mainChatId: context.chatId,
            prompt,
            ...(resume ? { subagentId, requestId } : { label: label || undefined, provider: body.provider }),
            permissions: context.subagentPermissions,
            ...(sourceTurn ? { sourceTurn } : {}),
          }),
        });
        const result = await response.json().catch(() => ({}));
        sendJson(res, response.status, result);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      sendJson(res, err instanceof ChatStatusRequestError || err instanceof ScheduledTaskRequestError || err instanceof ChatOperationError ? err.statusCode : 500, {
        ok: false, error: err instanceof Error ? err.message : String(err),
        ...(err instanceof ScheduledTaskRequestError && err.runId ? { runId: err.runId } : {}),
      });
    }
  });
  const terminals = installTerminalWebSocket(server);

  return new Promise((resolve, reject) => {
    const listen = (candidate: number, allowFallback: boolean) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        if (allowFallback && err.code === 'EADDRINUSE') {
          console.warn(`[weacon-agent] preferred port ${port} is in use; selecting an available port`);
          listen(0, false);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('could not resolve bound TCP port'));
          return;
        }
        resolve({
          server,
          port: address.port,
          close: async () => {
            await terminals.shutdown('agent-restart');
            await new Promise<void>((res) => server.close(() => res()));
          },
        });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, opts.host ?? '127.0.0.1');
    };

    listen(port, !opts.strictPort && port !== 0);
  });
}
