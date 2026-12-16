import 'server-only';
import { getAgent, dispatchAction } from '../agents/registry';
import { authenticateBoundAgent } from '../devbox/keys';
import { isChatProvider } from '../tasks/providers';
import { createSessionExportService } from '../tasks/session-export-service.mjs';
import { BotContextError, authorizeBotContextSource, loadBotContextSession, resolveBotContextSession, type BotContextSource } from './access';
import { listBotContextChats, type BotContextListOptions } from './list';
import { parseBotGrepOptions } from './grep-input';
import { botContextGrep } from './grep';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const EXPORT_ID = /^[0-9a-f-]{36}$/i;
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
function string(value: unknown, maximum: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\x00-\x1f]/.test(value)) throw new BotContextError('invalid text parameter');
  return value.trim();
}
export function parseBotContextInput(value: unknown) {
  const input = record(value), source = record(input.sourceContext);
  if (Object.keys(input).some((key) => !['agentId', 'sourceContext', 'operation', 'query', 'since', 'until', 'groupId', 'requirementId', 'limit', 'order', 'cursor', 'chatId', 'exportId', 'patterns', 'match', 'role', 'ignoreCase', 'searchId', 'sessionId', 'provider', 'snapshotId'].includes(key))) throw new BotContextError('unknown bot-context field');
  if (typeof input.agentId !== 'string' || !ID.test(input.agentId) || ['taskId', 'chatId', 'turnId'].some((key) => typeof source[key] !== 'string' || !ID.test(source[key] as string))
    || !isChatProvider(source.provider) || Object.keys(source).some((key) => !['taskId', 'chatId', 'turnId', 'provider'].includes(key))) throw new BotContextError('invalid source Chat context');
  const context: BotContextSource = { agentId: String(input.agentId), taskId: String(source.taskId), chatId: String(source.chatId), turnId: String(source.turnId), provider: source.provider };
  const operation = String(input.operation ?? '');
  if (!['list', 'export-init', 'export-status', 'export-file', 'export-cleanup', 'grep-init', 'grep-status', 'grep-results', 'grep-cleanup'].includes(operation)) throw new BotContextError('invalid bot-context operation');
  const options: BotContextListOptions = { limit: input.limit === undefined ? 50 : Number(input.limit), order: input.order === undefined ? 'desc' : input.order as 'asc' | 'desc',
    query: string(input.query, 200), since: string(input.since, 40), until: string(input.until, 40),
    groupId: string(input.groupId, 128), requirementId: string(input.requirementId, 20), cursor: string(input.cursor, 4096) };
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 200 || !['asc', 'desc'].includes(options.order)) throw new BotContextError('limit must be 1–200; order must be asc or desc');
  for (const date of [options.since, options.until]) if (date && (!/(Z|[+-]\d\d:\d\d)$/.test(date) || !Number.isFinite(Date.parse(date)))) throw new BotContextError('dates must be ISO timestamps with a timezone');
  if (options.since && options.until && Date.parse(options.since) >= Date.parse(options.until)) throw new BotContextError('since must be earlier than until');
  if (options.requirementId && !/^\d+$/.test(options.requirementId)) throw new BotContextError('invalid requirementId');
  const chatId = string(input.chatId, 64), exportId = string(input.exportId, 36), searchId = string(input.searchId, 36);
  const sessionId = string(input.sessionId, 128), provider = string(input.provider, 32), snapshotId = string(input.snapshotId, 36);
  if (chatId && !ID.test(chatId) || sessionId && !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || provider && !isChatProvider(provider)
    || snapshotId && !EXPORT_ID.test(snapshotId)) throw new BotContextError('invalid session identity');
  const grep = operation === 'grep-init' ? parseBotGrepOptions(input) : undefined;
  if (grep && options.limit > 100) throw new BotContextError('grep limit must be 1–100');
  if (operation.startsWith('grep-') && operation !== 'grep-init' && (!searchId || !EXPORT_ID.test(searchId))) throw new BotContextError('searchId is required');
  if (operation.startsWith('export-') && !chatId && !(operation === 'export-init' && sessionId)) throw new BotContextError('chatId or sessionId is required');
  if (operation.startsWith('export-') && operation !== 'export-init' && (!exportId || !EXPORT_ID.test(exportId))) throw new BotContextError('exportId is required');
  return { source: context, operation, options, chatId, exportId, grep, searchId, sessionId, provider, snapshotId };
}

export async function handleBotContextRequest(request: Request): Promise<Response> {
  const input = parseBotContextInput(await request.json());
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]?.trim();
  if (!bearer) throw new BotContextError('missing Agent credential', 401);
  const agent = await getAgent(input.source.agentId);
  if (!agent) throw new BotContextError('Agent not found', 401);
  const credential = await authenticateBoundAgent(bearer, input.source.agentId, agent.device_type);
  if (!credential.ok || !credential.ownerSsoId || credential.ownerSsoId !== agent.owner_sso_id) throw new BotContextError('invalid Agent credential', 401);
  const access = await authorizeBotContextSource(input.source);
  if (input.operation === 'list') return Response.json(await listBotContextChats(access, input.options), { headers: { 'Cache-Control': 'no-store' } });
  if (input.operation.startsWith('grep-')) {
    const result = input.operation === 'grep-init' ? await botContextGrep.init(input.source, { ...input.options, ...input.grep! })
      : input.operation === 'grep-cleanup' ? await botContextGrep.cleanup(input.source, input.searchId!)
      : await botContextGrep.read(input.source, input.searchId!, input.operation === 'grep-results');
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  }
  const target = input.sessionId ? await resolveBotContextSession(access, input.sessionId, input.provider, input.chatId)
    : await loadBotContextSession(access, input.chatId!);
  if (input.provider && target.provider !== input.provider) throw new BotContextError('provider mismatch', 409);
  const snapshot = input.snapshotId ? await botContextGrep.snapshot(input.source, input.snapshotId, target) : undefined;
  const service = createSessionExportService({
    loadSession: async (taskId: string, chatId: string) => {
      if (chatId !== target.chatId || taskId !== target.taskId) throw new BotContextError('export scope mismatch', 403);
      return loadBotContextSession(await authorizeBotContextSource(input.source), chatId);
    },
    dispatch: async (...args: Parameters<typeof dispatchAction>) => {
      // Streams recheck current Bot configuration and target authorization before every chunk.
      const current = await loadBotContextSession(await authorizeBotContextSource(input.source), target.chatId);
      if (['taskId', 'agentId', 'sessionId', 'provider'].some(key => current[key as keyof typeof current] !== target[key as keyof typeof target])) throw new BotContextError('session identity changed', 409);
      const exportId = (args[1].payload as Record<string, unknown> | undefined)?.exportId;
      if (typeof exportId === 'string') botContextGrep?.retainSnapshot(input.source, exportId);
      return dispatchAction(...args);
    },
  });
  const url = new URL('http://weacon.internal/session-export');
  url.searchParams.set('taskId', target.taskId); url.searchParams.set('chatId', target.chatId);
  const internal = new Request(url, { method: input.operation === 'export-init' ? 'POST' : 'GET', signal: request.signal,
    headers: { 'content-type': 'application/json', ...(request.headers.has('range') ? { range: request.headers.get('range')! } : {}),
      ...(request.headers.has('if-range') ? { 'if-range': request.headers.get('if-range')! } : {}) },
    ...(input.operation === 'export-init' ? { body: JSON.stringify({ taskId: target.taskId, chatId: target.chatId }) } : {}) });
  if (input.operation === 'export-init') {
    // A selected grep hit reuses its exact export; never silently replace an expired snapshot.
    const response = snapshot ? await service.status(internal, snapshot.exportId) : await service.prepare(internal);
    return Response.json({ ...await response.json(), chatId: target.chatId, taskId: target.taskId,
      provider: target.provider, sessionId: target.sessionId, requirementName: target.requirementName,
      groupId: target.groupId, chatName: target.chatName, ...(snapshot ? { snapshotId: snapshot.exportId } : {}) }, { status: response.status, headers: { 'Cache-Control': 'no-store' } });
  }
  if (input.operation === 'export-status') return service.status(internal, input.exportId!);
  if (input.operation === 'export-file') return service.file(internal, input.exportId!);
  return service.cleanup(internal, input.exportId!);
}
