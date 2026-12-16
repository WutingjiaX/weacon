import 'server-only';

import { queryWeaconRows } from '../rds';
import { decryptBotSecret } from '../user-bots/credentials';
import { fetchLarkAppMetadata, type LarkAppMetadata } from '../user-bots/lark-app';
import { compareSearchResults, searchSnippet, searchUpdatedAt } from './metadata-format';
import { escapeSearchLike } from './metadata-query';
import type { SearchResult } from './types';

interface BotRow {
  id: number;
  scope: 'user' | 'team';
  team_id: number | null;
  app_id: string;
  app_secret_encrypted: string;
  config_version: number;
  updated_at: string | Date;
}

interface CachedMetadata {
  metadata: LarkAppMetadata | null;
  expiresAt: number;
  promise: Promise<void>;
}

interface BotMetadataState {
  entries: Map<string, CachedMetadata>;
  queue: Array<() => Promise<void>>;
  running: number;
}

const CACHE_KEY = Symbol.for('weacon.search.bot-metadata');
const root = globalThis as typeof globalThis & { [CACHE_KEY]?: BotMetadataState };
const state: BotMetadataState = root[CACHE_KEY] ??= { entries: new Map(), queue: [], running: 0 };
const MAX_CANDIDATES = 100;

function drain(): void {
  while (state.running < 4 && state.queue.length) {
    const job = state.queue.shift()!;
    state.running++;
    void job().finally(() => { state.running--; drain(); });
  }
}

function cachedMetadata(row: BotRow): CachedMetadata {
  const key = `${row.id}:${row.config_version}:${row.app_id}`;
  const existing = state.entries.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing;
  // Bound cache and queued work across all users; never retain credentials in cached values.
  for (const [entryKey, entry] of state.entries) {
    if (entry.expiresAt <= Date.now()) state.entries.delete(entryKey);
  }
  while (state.entries.size >= 1_000) state.entries.delete(state.entries.keys().next().value!);
  if (state.queue.length >= 200) return existing ?? { metadata: null, expiresAt: 0, promise: Promise.resolve() };
  let resolve!: () => void;
  const entry: CachedMetadata = {
    metadata: existing?.metadata ?? null,
    expiresAt: Date.now() + 5 * 60_000,
    promise: new Promise<void>((done) => { resolve = done; }),
  };
  state.entries.set(key, entry);
  state.queue.push(async () => {
    try {
      entry.metadata = await fetchLarkAppMetadata(row.app_id, decryptBotSecret(row.app_secret_encrypted));
      entry.expiresAt = Date.now() + 5 * 60_000;
    } catch {
      entry.expiresAt = Date.now() + 60_000;
    } finally { resolve(); }
  });
  drain();
  return entry;
}

export async function searchBotMetadata(actorIds: string[], query: string, limit: number) {
  if (!actorIds.length) return { results: [] as SearchResult[], hasMore: false, warnings: [] as string[] };
  const placeholders = actorIds.map(() => '?').join(',');
  const term = query.toLocaleLowerCase();
  const rows = await queryWeaconRows<BotRow>(
    `SELECT bot.id, bot.scope, bot.team_id, bot.app_id, bot.app_secret_encrypted, bot.config_version, bot.updated_at
      FROM weacon_user_bots bot
      WHERE (bot.scope = 'user' AND bot.owner_sso_id IN (${placeholders}))
        OR (bot.scope = 'team' AND EXISTS (
          SELECT 1 FROM weacon_teams team JOIN weacon_team_members member ON member.team_id = team.id
          WHERE team.id = bot.team_id AND team.archived_at IS NULL AND member.user_id IN (${placeholders})
        ))
      ORDER BY CASE WHEN LOWER(bot.app_id) = ? THEN 0
        WHEN LOWER(bot.app_id) LIKE ? ESCAPE '!' THEN 1
        WHEN LOWER(bot.app_id) LIKE ? ESCAPE '!' THEN 2 ELSE 3 END,
        bot.updated_at DESC, bot.id DESC LIMIT ${MAX_CANDIDATES + 1}`,
    [...actorIds, ...actorIds, term, `${escapeSearchLike(term)}%`, `%${escapeSearchLike(term)}%`],
  );
  const candidates = rows.slice(0, MAX_CANDIDATES).map((row) => ({ row, entry: cachedMetadata(row) }));
  // Cold or unavailable Lark APIs must not block the global search request for ten seconds.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(candidates.map(({ entry }) => entry.promise)),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, 500); }),
  ]);
  if (timer) clearTimeout(timer);
  const results: SearchResult[] = [];
  for (const { row, entry } of candidates) {
    const metadata = entry.metadata;
    if (![row.app_id, metadata?.name ?? '', metadata?.description ?? ''].some((value) => value.toLocaleLowerCase().includes(term))) continue;
    results.push({
      id: String(row.id), type: 'bot', title: metadata?.name || row.app_id,
      subtitle: `${row.scope === 'team' ? '团队机器人' : '个人机器人'} · ${row.app_id}`,
      snippet: searchSnippet(metadata?.description, query),
      href: row.scope === 'team' ? `/team-bots?bot=${row.id}&team=${row.team_id}` : `/bots?bot=${row.id}`,
      ...(row.team_id != null ? { teamId: Number(row.team_id) } : {}),
      updatedAt: searchUpdatedAt(row.updated_at),
    });
  }
  const appIds = new Map(candidates.map(({ row }) => [String(row.id), row.app_id.toLocaleLowerCase()]));
  const appRank = (result: SearchResult) => {
    const fields = [result.title.toLocaleLowerCase(), appIds.get(result.id) ?? ''];
    return fields.some((field) => field === term) ? 0 : fields.some((field) => field.startsWith(term)) ? 1 : 2;
  };
  results.sort((left, right) => appRank(left) - appRank(right) || compareSearchResults(left, right, query));
  const warnings: string[] = [];
  if (candidates.some(({ entry }) => !entry.metadata)) warnings.push('部分机器人名称正在加载或暂不可用，可先通过 App ID 搜索，稍后重试。');
  if (rows.length > MAX_CANDIDATES) warnings.push('机器人名称搜索目前覆盖最近更新的 100 个可见机器人；App ID 搜索优先匹配。');
  return { results: results.slice(0, limit), hasMore: results.length > limit || rows.length > MAX_CANDIDATES, warnings };
}
