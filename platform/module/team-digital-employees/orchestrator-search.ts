import 'server-only';

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dispatchAction } from '../agents/registry';
import { sessionSecret } from '../auth/config';
import { queryWeaconRows } from '../rds';
import {
  listDispatchTasks, requireCurrentOrchestrator, resolveOrchestratorChat, validateOrchestratorChatGrant,
  OrchestratorAccessError, type OrchestratorSource,
} from './orchestrator-access';

const PAGE_SIZE = 8;
const CURSOR_TTL = 15 * 60_000;
const SUPPORTED = new Set(['claude-code', 'codex', 'traex', 'pi', 'dsh']);

interface Resume {
  chatId: string;
  sessionId: string;
  exportId: string;
  sha256: string;
  shareRevision: string;
  chatGrantId: string;
  offset: number;
  record: number;
  skipRecord: boolean;
}
interface Position { after: string | null; resume?: Resume }

function signature(value: string) {
  return createHmac('sha256', sessionSecret()).update('weacon-orchestrator-search-v1:').update(value).digest();
}

function encodeCursor(position: Position, scope: string): string {
  const value = Buffer.from(JSON.stringify({ ...position, scope, expiresAt: Date.now() + CURSOR_TTL })).toString('base64url');
  return `${value}.${signature(value).toString('base64url')}`;
}

function decodeCursor(cursor: unknown, scope: string): Position {
  if (cursor === undefined) return { after: null };
  try {
    if (typeof cursor !== 'string' || cursor.length > 2200 || !/^[\w-]+\.[\w-]+$/.test(cursor)) throw new Error();
    const [value, mac] = cursor.split('.');
    const expected = signature(value);
    const actual = Buffer.from(mac, 'base64url');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error();
    const state = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Position & { scope: string; expiresAt: number };
    if (state.scope !== scope || !Number.isSafeInteger(state.expiresAt) || state.expiresAt <= Date.now()
      || (state.after !== null && (typeof state.after !== 'string' || !/^[1-9]\d{0,19}$/.test(state.after)))) throw new Error();
    const resume = state.resume;
    if (resume && (!/^[a-f0-9-]{36}$/i.test(resume.exportId) || !/^[a-f0-9]{64}$/.test(resume.sha256)
      || !Number.isSafeInteger(resume.offset) || resume.offset <= 0 || !Number.isSafeInteger(resume.record) || resume.record < 1
      || typeof resume.chatId !== 'string' || typeof resume.sessionId !== 'string' || typeof resume.skipRecord !== 'boolean'
      || typeof resume.shareRevision !== 'string' || typeof resume.chatGrantId !== 'string')) throw new Error();
    return state;
  } catch {
    throw new OrchestratorAccessError('搜索游标无效、已过期或不属于本次授权，请重新搜索', 410);
  }
}

async function readResult(devboxId: string, type: string, payload: Record<string, unknown>, deadline: number) {
  const timeoutMs = Math.min(5_000, deadline - Date.now());
  if (timeoutMs <= 0) throw new Error('search timeout');
  const response = await dispatchAction(devboxId, { type, payload }, { timeoutMs, persist: false, affectsCircuitBreaker: false });
  const body = response.body as { ok?: boolean; result?: Record<string, unknown> } | null;
  if (!response.ok || body?.ok !== true || !body.result) throw new Error('search unavailable');
  return body.result;
}

async function searchChat(source: OrchestratorSource, chatId: string, devboxId: string, query: string, deadline: number, resume?: Resume) {
  await requireCurrentOrchestrator(source);
  const { chat, task, grant } = await resolveOrchestratorChat(source, chatId);
  if (task.agent_id !== devboxId) return null;
  if (resume && (chat.session_id !== resume.sessionId || grant.shareRevision !== resume.shareRevision
    || grant.chatGrantId !== resume.chatGrantId)) {
    throw new OrchestratorAccessError('会话或检索授权已变更，请重新搜索', 410);
  }
  const title = chat.title ?? '未命名对话';
  const titleMatched = title.toLowerCase().includes(query.toLowerCase());
  const base = { chatId, taskId: task.task_id, title, provider: chat.provider, titleMatched, grant, sessionId: chat.session_id };
  if (!chat.session_id) return { ...base, status: 'no-session', hits: [] };
  if (!SUPPORTED.has(chat.provider)) return { ...base, status: 'unsupported-provider', hits: [] };
  const identity = { chatId, taskId: task.task_id, sessionId: chat.session_id, provider: chat.provider };
  const exportId = resume?.exportId ?? randomUUID();
  let prepared = Boolean(resume);
  let keepSnapshot = Boolean(resume);
  async function checkCurrent() {
    const current = await validateOrchestratorChatGrant(grant, chatId);
    if (current.task.agent_id !== devboxId || current.chat.session_id !== identity.sessionId || current.chat.provider !== identity.provider) {
      throw new Error('session changed');
    }
  }
  try {
    let sha256: string;
    if (resume) {
      await checkCurrent();
      const snapshot = await readResult(devboxId, 'chat-session-transfer',
        { ...identity, exportId, operation: 'download-status' }, deadline);
      if (snapshot.status !== 'ready' || snapshot.exportId !== exportId || snapshot.chatId !== chatId
        || snapshot.sessionId !== identity.sessionId || snapshot.provider !== identity.provider || snapshot.sha256 !== resume.sha256) {
        throw new OrchestratorAccessError('会话快照已过期或变更，请重新搜索', 410);
      }
      sha256 = resume.sha256;
    } else {
      const probe = await readResult(devboxId, 'chat-search',
        { mode: 'bot-context-grep', probe: true, patterns: ['weacon-grep-probe'] }, deadline);
      if (probe.grepVersion !== 1) return { ...base, status: 'unsupported-agent', hits: [] };
      await checkCurrent();
      prepared = true;
      let snapshot = await readResult(devboxId, 'chat-session-transfer',
        { ...identity, exportId, operation: 'download-init', readOnlySource: true }, deadline);
      while (snapshot.status === 'preparing') {
        await delay(200);
        await checkCurrent();
        snapshot = await readResult(devboxId, 'chat-session-transfer', { ...identity, exportId, operation: 'download-status' }, deadline);
      }
      if (snapshot.status !== 'ready' || snapshot.exportId !== exportId || snapshot.chatId !== chatId
        || snapshot.sessionId !== identity.sessionId || snapshot.provider !== identity.provider
        || typeof snapshot.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.sha256)) throw new Error('invalid snapshot');
      sha256 = snapshot.sha256;
    }
    await checkCurrent();
    const result = await readResult(devboxId, 'chat-search', {
      ...identity, exportId, mode: 'bot-context-grep', patterns: [query], match: 'any',
      role: 'visible', ignoreCase: true, limit: 3, offset: resume?.offset ?? 0, record: resume?.record ?? 1,
      ...(resume?.skipRecord ? { skipRecord: true } : {}),
    }, deadline);
    if (result.grepVersion !== 1 || result.snapshotId !== exportId || result.sha256 !== sha256 || !Array.isArray(result.hits)) {
      throw new Error('invalid search response');
    }
    await checkCurrent();
    const hits = result.hits.slice(0, 3).flatMap((hit: { role?: unknown; snippet?: unknown } | null) =>
      hit && (hit.role === 'user' || hit.role === 'assistant') && typeof hit.snippet === 'string'
        ? [{ role: hit.role, snippet: hit.snippet.slice(0, 640) }] : []);
    let next: Resume | undefined;
    if (result.hasMore === true) {
      const offset = Number(result.nextOffset), record = Number(result.nextRecord);
      if (!Number.isSafeInteger(offset) || offset <= (resume?.offset ?? 0)
        || !Number.isSafeInteger(record) || record < (resume?.record ?? 1)) throw new Error('non-advancing search cursor');
      next = { chatId, sessionId: identity.sessionId, exportId, sha256, offset, record, skipRecord: result.nextSkipRecord === true,
        shareRevision: grant.shareRevision, chatGrantId: grant.chatGrantId };
    }
    keepSnapshot = Boolean(next);
    return { ...base, next, status: next || Array.isArray(result.partialReasons) && result.partialReasons.length ? 'partial' : 'scanned', hits };
  } catch (error) {
    await checkCurrent();
    if (error instanceof OrchestratorAccessError) throw error;
    if (resume) throw new OrchestratorAccessError('会话快照暂不可搜索，请使用原搜索游标重试', 503);
    return { ...base, status: Date.now() >= deadline ? 'timeout' : 'unavailable', hits: [] };
  } finally {
    if (prepared && !keepSnapshot) {
      await dispatchAction(devboxId, {
        type: 'chat-session-transfer', payload: { ...identity, exportId, operation: 'download-cleanup', revoke: true },
      }, { timeoutMs: 2_000, persist: false, affectsCircuitBreaker: false }).catch(() => {});
    }
  }
}

export async function searchOrchestratorChats(source: OrchestratorSource, devboxId: string, query: string, cursor?: unknown) {
  const scope = createHash('sha256').update(JSON.stringify([
    source.teamId, source.agentId, source.actorSsoId, source.taskId, source.revision, devboxId, query,
  ])).digest('hex');
  const initial = decodeCursor(cursor, scope);
  const tasks = await listDispatchTasks(source.teamId, devboxId);
  if (!tasks.length) return { ok: true, results: [], nextCursor: null };
  const rows = await queryWeaconRows<{ chat_id: string; position: string }>(
    `SELECT chat.chat_id, CAST(chat.id AS CHAR) AS position FROM weacon_team_orchestrator_chats grant_row
       JOIN weacon_task_chats chat ON chat.chat_id = grant_row.chat_id
         AND chat.task_id = grant_row.task_id AND chat.owner_sso_id = grant_row.owner_sso_id
       JOIN weacon_team_members member ON member.id = grant_row.owner_member_id AND member.team_id = grant_row.team_id
      WHERE grant_row.team_id = ? AND chat.task_id IN (${tasks.map(() => '?').join(',')})
        ${initial.after ? 'AND chat.id < CAST(? AS UNSIGNED)' : ''}
      ORDER BY chat.id DESC LIMIT ${PAGE_SIZE + 1}`,
    [source.teamId, ...tasks.map(task => task.id), ...(initial.after ? [initial.after] : [])],
  );
  const page = rows.slice(0, PAGE_SIZE);
  const deadline = Date.now() + 18_000;
  const results: Awaited<ReturnType<typeof searchChat>>[] = [];
  let after = initial.after;
  let resume: Resume | undefined;
  let processed = 0;
  if (initial.resume) {
    const result = await searchChat(source, initial.resume.chatId, devboxId, query, deadline, initial.resume);
    if (!result) throw new OrchestratorAccessError('会话或检索授权已变更，请重新搜索', 410);
    results.push(result);
    resume = 'next' in result ? result.next : undefined;
  }
  for (const row of page) {
    if (resume || Date.now() >= deadline) break;
    const result = await searchChat(source, row.chat_id, devboxId, query, deadline).catch(() => null);
    results.push(result);
    after = row.position;
    processed++;
    resume = result && 'next' in result ? result.next : undefined;
  }
  await requireCurrentOrchestrator(source);
  const authorized = await Promise.all(results.map(async result => {
    if (!result) return null;
    try {
      const { grant, sessionId, ...fields } = result;
      const { next: _next, ...publicResult } = { next: undefined, ...fields };
      const { task, chat } = await validateOrchestratorChatGrant(grant, result.chatId);
      return task.agent_id === devboxId && chat.session_id === sessionId ? publicResult : null;
    } catch { return null; }
  }));
  if (resume && !authorized.some(result => result?.chatId === resume?.chatId)) resume = undefined;
  const nextCursor = resume || rows.length > processed ? encodeCursor({ after, ...(resume ? { resume } : {}) }, scope) : null;
  return { ok: true, results: authorized.filter(result => result && (result.titleMatched || result.hits.length || result.status !== 'scanned')),
    nextCursor };
}
