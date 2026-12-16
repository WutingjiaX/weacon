import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dispatchAction } from '../agents/registry';
import { authorizeBotContextSource, loadBotContextSession, BotContextError, type BotContextSource } from './access';
import { listBotContextChats } from './list';
import type { BotGrepQuery } from './grep-input';

type Target = Awaited<ReturnType<typeof loadBotContextSession>>;
type Candidate = Awaited<ReturnType<typeof listBotContextChats>>['items'][number];
interface Snapshot { target: Target; exportId: string; snapshotAt: string; sha256: string; byteSize: number }
interface Position { snapshot: Snapshot; offset: number; record: number; skipRecord?: boolean }
interface Hit extends Record<string, unknown> { chatId: string; snapshotId: string }
interface Job {
  id: string; scope: string; signature: string; query: BotGrepQuery; source: BotContextSource;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'; expiresAt: number; deadline: number;
  hits: Hit[]; failures: { chatId: string; reason: string }[]; reasons: Set<string>; error?: string;
  candidates: Candidate[]; listCursor?: string; exhausted: boolean; current?: Position;
  pending: Position[]; deferred: Position[]; perChatHits: Map<string, number>;
  scanned: number; discovered: number; scannedBytes: number; snapshots: Map<string, Snapshot>;
  controller: AbortController; nextSearchId?: string;
}
const TTL = 15 * 60_000;
const scopeKey = (source: BotContextSource) => JSON.stringify([source.agentId, source.taskId, source.chatId, source.provider, source.turnId]);
const signature = (q: BotGrepQuery) => createHash('sha256').update(JSON.stringify({ patterns: q.patterns, match: q.match, role: q.role,
  ignoreCase: q.ignoreCase, query: q.query, since: q.since, until: q.until, groupId: q.groupId, requirementId: q.requirementId, order: q.order })).digest('hex');
function failureReason(error: unknown): string {
  if (error instanceof BotContextError) return error.status === 409 ? 'identity-changed' : 'permission-revoked';
  const text = error instanceof Error ? error.message : '';
  if (/update|unsupported|invalid query|unknown action/i.test(text)) return 'unsupported-agent';
  if (/offline|unavailable \(503\)|not found \(404\)/i.test(text)) return 'agent-offline';
  if (/timed?\s*out|timeout/i.test(text)) return 'timeout';
  if (/not found|missing|no native|ENOENT/i.test(text)) return 'missing-session';
  return 'snapshot-or-search-failed';
}

/** Ephemeral search state. Restart/expiry is explicit (410), never an empty successful result. */
export function createBotContextGrepService(dependencies = {
  authorize: authorizeBotContextSource, load: loadBotContextSession, list: listBotContextChats, dispatch: dispatchAction,
}) {
  const jobs = new Map<string, Job>();
  async function access(job: Job) { job.controller.signal.throwIfAborted(); return dependencies.authorize(job.source); }
  async function checked(job: Job, target: Target) {
    const current = await dependencies.load(await access(job), target.chatId);
    if (['sessionId', 'provider', 'agentId', 'taskId'].some(key => current[key as keyof Target] !== target[key as keyof Target])) throw new BotContextError('source session identity changed', 409);
    return current;
  }
  async function dispatch(job: Job, target: Target, type: string, payload: Record<string, unknown>) {
    await checked(job, target);
    job.controller.signal.throwIfAborted();
    const response = await dependencies.dispatch(target.agentId, { type, payload }, { timeoutMs: 10_000 });
    const body = response.body as { ok?: boolean; error?: string; result?: Record<string, unknown> } | undefined;
    if (!response.ok || body?.ok !== true) throw new Error(body?.error || `Agent unavailable (${response.status})`);
    job.controller.signal.throwIfAborted();
    return body.result ?? {};
  }
  const identity = (target: Target) => ({ chatId: target.chatId, taskId: target.taskId, provider: target.provider, sessionId: target.sessionId });
  async function discardUnusedSnapshot(job: Job, snapshot: Snapshot) {
    if (job.hits.some(h => h.snapshotId === snapshot.exportId)) return;
    job.snapshots.delete(snapshot.exportId);
    if ([...jobs.values()].some(other => other.snapshots.has(snapshot.exportId))) return;
    await dependencies.dispatch(snapshot.target.agentId, { type: 'chat-session-transfer',
      payload: { ...identity(snapshot.target), exportId: snapshot.exportId, operation: 'download-cleanup', revoke: true } }, { timeoutMs: 5_000 }).catch(() => {});
  }
  async function remove(job: Job) {
    job.controller.abort();
    await Promise.allSettled([...job.snapshots.values()].filter(s => ![...jobs.values()].some(other => other !== job && other.snapshots.has(s.exportId))).map(s => dependencies.dispatch(s.target.agentId, {
      type: 'chat-session-transfer', payload: { ...identity(s.target), exportId: s.exportId, operation: 'download-cleanup', revoke: true },
    }, { timeoutMs: 5_000 })));
    job.hits = []; job.snapshots.clear();
  }
  function prune() {
    for (const [id, job] of jobs) if (job.expiresAt <= Date.now()) { jobs.delete(id); void remove(job); }
  }
  const timer = setInterval(prune, 60_000); timer.unref();
  function get(source: BotContextSource, id: string) {
    prune();
    const job = jobs.get(id);
    if (!job || job.scope !== scopeKey(source)) throw new BotContextError('search not found or expired; start a new grep', 410);
    return job;
  }
  function result(job: Job) {
    const hasMore = job.status !== 'running' && job.status !== 'failed' && job.status !== 'cancelled'
      && Boolean(job.current || job.pending.length || job.deferred.length || job.candidates.length || !job.exhausted);
    return { ok: true, searchId: job.id, status: job.status, coverage: { candidateSessions: job.discovered,
      scannedSessions: job.scanned, failedSessions: job.failures.length, scannedBytes: job.scannedBytes, candidateRangeComplete: job.exhausted },
      partialReasons: [...job.reasons], failures: job.failures, ...(job.error ? { error: job.error } : {}),
      hasMore, nextCursor: hasMore ? job.id : null, expiresAt: new Date(job.expiresAt).toISOString() };
  }
  async function prepare(job: Job, target: Target): Promise<Snapshot> {
    const exportId = randomUUID();
    const snapshot: Snapshot = { target, exportId, snapshotAt: '', sha256: '', byteSize: 0 };
    job.snapshots.set(exportId, snapshot);
    let state = await dispatch(job, target, 'chat-session-transfer', { ...identity(target), exportId, operation: 'download-init', readOnlySource: true });
    while (state.status === 'preparing') {
      if (Date.now() >= job.deadline) throw new Error('snapshot preparation timed out');
      await delay(250, undefined, { signal: job.controller.signal });
      state = await dispatch(job, target, 'chat-session-transfer', { ...identity(target), exportId, operation: 'download-status' });
    }
    if (state.status !== 'ready') throw new Error(String(state.error ?? 'snapshot unavailable or export failed'));
    if (state.exportId !== exportId || state.chatId !== target.chatId || state.sessionId !== target.sessionId || state.provider !== target.provider
      || !Number.isSafeInteger(state.byteSize) || Number(state.byteSize) <= 0 || !/^[a-f0-9]{64}$/.test(String(state.sha256))
      || !Number.isFinite(Date.parse(String(state.snapshotAt)))) throw new Error('invalid snapshot identity');
    Object.assign(snapshot, { snapshotAt: String(state.snapshotAt), sha256: String(state.sha256), byteSize: Number(state.byteSize) });
    return snapshot;
  }
  async function run(job: Job) {
    try {
      // One worker per job; each source action shares Agent's existing two-search budget.
      while (!job.controller.signal.aborted) {
        if (!job.current && !job.candidates.length && job.exhausted && !job.pending.length) break;
        if (Date.now() >= job.deadline || job.scanned + job.failures.length >= 100 || job.scannedBytes >= 128 * 1024 * 1024 || job.hits.length >= job.query.limit) {
          job.reasons.add(job.hits.length >= job.query.limit ? 'result-limit' : 'scan-budget'); break;
        }
        if (!job.current && !job.candidates.length && !job.exhausted) {
          const page = await dependencies.list(await access(job), { ...job.query, limit: 100, cursor: job.listCursor });
          job.candidates = page.items; job.discovered += page.items.length;
          job.listCursor = page.nextCursor ?? undefined; job.exhausted = !page.hasMore;
          if (!page.items.length && !job.exhausted) throw new Error('candidate pagination did not advance');
          if (!page.items.length && !job.pending.length) break;
        }
        if (!job.current && !job.candidates.length) job.current = job.pending.shift();
        let chatId = job.current?.snapshot.target.chatId;
        try {
          if (!job.current) {
            const candidate = job.candidates.shift()!; chatId = candidate.chatId;
            const target = await dependencies.load(await access(job), candidate.chatId);
            if (!target.sessionId) throw new Error('no native session');
            // Probe without user text; old Agents cannot audit the real patterns as an unknown payload.
            const probe = await dispatch(job, target, 'chat-search', { mode: 'bot-context-grep', probe: true, patterns: ['weacon-grep-probe'] });
            if (probe.grepVersion !== 1) throw new Error('source Agent needs an update for structured grep');
            job.current = { snapshot: await prepare(job, target), offset: 0, record: 1 };
          }
          const position = job.current, snapshot = position.snapshot, target = snapshot.target;
          const remaining = Math.min(3 - (job.perChatHits.get(target.chatId) ?? 0), job.query.limit - job.hits.length);
          if (remaining <= 0) { job.deferred.push(position); job.current = undefined; job.reasons.add('per-session-limit'); continue; }
          const page = await dispatch(job, target, 'chat-search', { ...identity(target), exportId: snapshot.exportId,
            mode: 'bot-context-grep', patterns: job.query.patterns, match: job.query.match, role: job.query.role, ignoreCase: job.query.ignoreCase,
            offset: position.offset, record: position.record, skipRecord: position.skipRecord, limit: remaining });
          if (page.grepVersion !== 1 || page.snapshotId !== snapshot.exportId || page.sha256 !== snapshot.sha256 || !Array.isArray(page.hits)
            || page.hits.length > remaining || typeof page.hasMore !== 'boolean'
            || page.hits.some((hit: Record<string, unknown>) => !hit || typeof hit.snippet !== 'string' || hit.snippet.length > 1000
              || !['user', 'assistant', 'tool'].includes(String(hit.role)) || !Array.isArray(hit.matchedPatterns)
              || !hit.matchedPatterns.length || hit.matchedPatterns.length > 8 || hit.matchedPatterns.some(p => !job.query.patterns.includes(String(p)))
              || typeof hit.hitId !== 'string' || !/^[a-f0-9]{64}$/.test(hit.hitId)
              || !hit.location || typeof hit.location !== 'object' || Array.isArray(hit.location)
              || !Number.isSafeInteger((hit.location as Record<string, unknown>).record)
              || Number((hit.location as Record<string, unknown>).record) < position.record
              || typeof (hit.location as Record<string, unknown>).textField !== 'string'
              || String((hit.location as Record<string, unknown>).textField).length > 256)
            || !Number.isSafeInteger(page.scannedBytes) || Number(page.scannedBytes) < 0 || Number(page.scannedBytes) > snapshot.byteSize - position.offset
            || !Array.isArray(page.partialReasons) || page.partialReasons.length > 8 || page.partialReasons.some(reason => !['oversized-record', 'invalid-or-incomplete-record', 'record-budget', 'scan-budget'].includes(String(reason)))
            || page.hasMore && (!Number.isSafeInteger(page.nextOffset) || Number(page.nextOffset) <= position.offset || Number(page.nextOffset) >= snapshot.byteSize
              || !Number.isSafeInteger(page.nextRecord) || Number(page.nextRecord) < position.record)) throw new Error('invalid structured grep response');
          await checked(job, target); // revoke while the scan was in flight: publish no snippets
          job.hits.push(...page.hits.map((hit: Record<string, unknown>) => ({ role: hit.role, snippet: hit.snippet,
            matchedPatterns: hit.matchedPatterns, location: { record: (hit.location as Record<string, unknown>).record,
              textField: (hit.location as Record<string, unknown>).textField }, hitId: hit.hitId, chatId: target.chatId,
            sessionId: target.sessionId, provider: target.provider, groupName: target.requirementName, groupId: target.groupId,
            chatName: target.chatName, snapshotId: snapshot.exportId, snapshotAt: snapshot.snapshotAt })));
          job.perChatHits.set(target.chatId, (job.perChatHits.get(target.chatId) ?? 0) + page.hits.length);
          for (const reason of Array.isArray(page.partialReasons) ? page.partialReasons : []) job.reasons.add(String(reason));
          job.scannedBytes += Number(page.scannedBytes);
          if (page.hasMore) {
            job.current = { snapshot, offset: Number(page.nextOffset), record: Number(page.nextRecord), skipRecord: page.nextSkipRecord === true };
          } else { job.scanned++; job.current = undefined; await discardUnusedSnapshot(job, snapshot); }
        } catch (error) {
          if (job.controller.signal.aborted) throw error;
          // Loss of the originating sender's authorization invalidates the whole job.
          await access(job);
          job.failures.push({ chatId: chatId ?? '', reason: failureReason(error) });
          job.current = undefined; job.reasons.add('failed-sessions');
          for (const snapshot of [...job.snapshots.values()].filter(s => s.target.chatId === chatId)) await discardUnusedSnapshot(job, snapshot);
        }
      }
      job.status = job.reasons.size ? 'partial' : 'completed';
    } catch { job.status = job.controller.signal.aborted ? 'cancelled' : 'failed'; job.error = 'Search interrupted or authorization revoked; start a new grep'; job.hits = []; }
  }
  return {
    retainSnapshot(source: BotContextSource, exportId: string) {
      // Called after ACL checks for every download status/read. Large downloads keep their search snapshot alive.
      for (const job of jobs.values()) if (job.scope === scopeKey(source) && job.snapshots.has(exportId) && job.expiresAt > Date.now()) job.expiresAt = Date.now() + TTL;
    },
    async init(source: BotContextSource, query: BotGrepQuery) {
      prune(); await dependencies.authorize(source);
      let previous: Job | undefined;
      if (query.cursor) {
        previous = get(source, query.cursor);
        if (previous.signature !== signature(query)) throw new BotContextError('cursor does not match grep query');
        if (previous.status === 'running' || !result(previous).hasMore) throw new BotContextError('cursor has no continuation');
        if (previous.nextSearchId) return result(get(source, previous.nextSearchId));
      }
      if (jobs.size >= 64 || [...jobs.values()].filter(j => j.scope === scopeKey(source) && j.status === 'running').length >= 2) throw new BotContextError('too many active searches; clean up or retry later', 429);
      const id = randomUUID();
      const job: Job = { id, scope: scopeKey(source), signature: signature(query), query: { ...query, cursor: undefined }, source,
        status: 'running', expiresAt: Date.now() + TTL, deadline: Date.now() + 2 * 60_000, hits: [], failures: [], reasons: new Set(),
        candidates: previous ? [...previous.candidates] : [], listCursor: previous?.listCursor, exhausted: previous?.exhausted ?? false,
        current: previous?.current, pending: previous ? [...previous.pending, ...previous.deferred] : [], deferred: [], perChatHits: new Map(),
        discovered: previous ? previous.candidates.length + previous.pending.length + previous.deferred.length + (previous.current ? 1 : 0) : 0,
        scanned: 0, scannedBytes: 0, snapshots: new Map(), controller: new AbortController() };
      if (job.current) job.snapshots.set(job.current.snapshot.exportId, job.current.snapshot);
      // Deferred native files resume after the unvisited candidates; every page keeps a per-Chat cap.
      for (const position of job.pending) job.snapshots.set(position.snapshot.exportId, position.snapshot);
      jobs.set(id, job); if (previous) previous.nextSearchId = id;
      void run(job);
      return result(job);
    },
    async read(source: BotContextSource, id: string, includeHits: boolean) {
      const job = get(source, id);
      await dependencies.authorize(source);
      if (includeHits && job.status !== 'running') {
        // Recheck every distinct target on every results read, including cached pages.
        for (const chatId of new Set(job.hits.map(h => h.chatId))) {
          const snapshot = [...job.snapshots.values()].find(s => s.target.chatId === chatId);
          if (!snapshot) throw new BotContextError('snapshot expired', 410);
          await checked(job, snapshot.target);
        }
      }
      return { ...result(job), ...(includeHits ? { hits: job.status === 'running' ? [] : job.hits } : {}) };
    },
    async snapshot(source: BotContextSource, id: string, target: Target) {
      prune(); await dependencies.authorize(source);
      const job = [...jobs.values()].find(j => j.scope === scopeKey(source) && j.snapshots.has(id));
      const snapshot = job?.snapshots.get(id);
      if (!job || !snapshot) throw new BotContextError('snapshot expired or not in this search; rerun grep or explicitly download latest without snapshot-id', 410);
      if (snapshot.target.chatId !== target.chatId || snapshot.target.sessionId !== target.sessionId || snapshot.target.provider !== target.provider) throw new BotContextError('snapshot identity mismatch', 409);
      await checked(job, snapshot.target);
      return snapshot;
    },
    async cleanup(source: BotContextSource, id: string) {
      const job = get(source, id); await dependencies.authorize(source);
      job.status = 'cancelled'; await remove(job); jobs.delete(id);
      return { ok: true, searchId: id, status: 'cancelled' };
    },
  };
}
export const botContextGrep = createBotContextGrepService();
